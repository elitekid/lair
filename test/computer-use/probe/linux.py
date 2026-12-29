"""Step 0 of the Linux runner, X11 session: bring a covered canvas window forward, drag in it with real input and
put the user's window and pointer back; and what a covered window takes without coming forward.

Roles: linux.py (driver), linux.py target <log>, linux.py user <log>. Needs python3-gi (GTK 3) and python3-xlib.
"""
import json
import os
import random
import subprocess
import sys
import time


def window(role, log):
    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('Gdk', '3.0')
    from gi.repository import Gdk, Gtk

    out = open(log, 'a', buffering=1)
    held = [False]
    win = Gtk.Window(title='lair-probe-' + role)
    area = Gtk.DrawingArea()
    area.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.POINTER_MOTION_MASK)

    def note(kind, e):
        out.write('%s %d %d\n' % (kind, e.x, e.y))

    def press(_, e):
        held[0] = True
        note('down', e)

    def motion(_, e):
        if held[0]:
            note('move', e)

    def release(_, e):
        held[0] = False
        note('up', e)

    def draw(_, cr):
        cr.set_source_rgb(1, 1, 1)
        cr.paint()
        if role == 'target':
            cr.set_source_rgb(1, 0, 0)
            cr.rectangle(20, 20, 120, 80)
            cr.fill()

    area.connect('button-press-event', press)
    area.connect('motion-notify-event', motion)
    area.connect('button-release-event', release)
    area.connect('draw', draw)
    win.add(area)
    if role == 'target':
        win.set_default_size(640, 480)
        win.move(150, 120)
    else:
        win.set_default_size(900, 700)
    win.connect('destroy', Gtk.main_quit)
    win.show_all()
    if role == 'user':
        win.maximize()
    Gtk.main()


def lines(path):
    try:
        with open(path) as f:
            return f.read().split('\n')[:-1]
    except FileNotFoundError:
        return []


def drive(directory):
    from Xlib import X, XK, display, protocol
    from Xlib.ext import composite, xtest

    d = display.Display()
    root = d.screen().root
    atom = d.intern_atom
    logs = {r: os.path.join(directory, r + '.log') for r in ('target', 'user')}
    for p in logs.values():
        if os.path.exists(p):
            os.remove(p)
    me = os.path.abspath(__file__)
    procs = [subprocess.Popen([sys.executable, me, r, logs[r]]) for r in ('target', 'user')]

    def find(title):
        for wid in (root.get_full_property(atom('_NET_CLIENT_LIST'), X.AnyPropertyType) or type('e', (), {'value': []})).value:
            w = d.create_resource_object('window', wid)
            name = w.get_full_property(atom('_NET_WM_NAME'), 0)
            if name and name.value.decode() == title:
                return w
        return None

    def wait(fn, seconds):
        end = time.time() + seconds
        while time.time() < end:
            v = fn()
            if v:
                return v
            time.sleep(0.005)
        return None

    def active():
        v = root.get_full_property(atom('_NET_ACTIVE_WINDOW'), X.AnyPropertyType)
        return v.value[0] if v and v.value else 0

    def activate(w):
        # Source indication 2: a pager acting for the user, which window managers honour.
        e = protocol.event.ClientMessage(window=w, client_type=atom('_NET_ACTIVE_WINDOW'), data=(32, [2, X.CurrentTime, 0, 0, 0]))
        root.send_event(e, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
        d.flush()
        return bool(wait(lambda: active() == w.id, 0.4))

    def origin(w):
        p = w.translate_coords(root, 0, 0)
        return -p.x, -p.y

    def move(x, y):
        xtest.fake_input(d, X.MotionNotify, x=x, y=y)
        d.sync()

    def button(down):
        xtest.fake_input(d, X.ButtonPress if down else X.ButtonRelease, 1)
        d.sync()

    def pointer():
        q = root.query_pointer()
        return q.root_x, q.root_y

    def dragged(path, start, a, b):
        def check():
            got = lines(path)[start:]
            if not got or not got[-1].startswith('up '):
                return None
            downs = [s for s in got if s.startswith('down ')]
            moves = [s for s in got if s.startswith('move ')]

            def near(s, p):
                _, x, y = s.split()
                return abs(int(x) - p[0]) <= 2 and abs(int(y) - p[1]) <= 2
            return len(downs) == 1 and len(moves) >= 4 and near(downs[0], a) and near(got[-1], b)
        return bool(wait(check, 0.6))

    def send_drag(w, a, b):
        ox, oy = origin(w)

        def event(cls, x, y, detail, state):
            return cls(time=X.CurrentTime, root=root, window=w, same_screen=1, child=X.NONE,
                       root_x=ox + x, root_y=oy + y, event_x=x, event_y=y, state=state, detail=detail)
        w.send_event(event(protocol.event.ButtonPress, a[0], a[1], 1, 0), propagate=True)
        for k in range(1, 9):
            w.send_event(event(protocol.event.MotionNotify, a[0] + (b[0] - a[0]) * k // 8, a[1] + (b[1] - a[1]) * k // 8, 0, X.Button1Mask), propagate=True)
        w.send_event(event(protocol.event.ButtonRelease, b[0], b[1], 1, X.Button1Mask), propagate=True)
        d.flush()

    result = {}
    try:
        target = wait(lambda: find('lair-probe-target'), 10)
        user = wait(lambda: find('lair-probe-user'), 10)
        if not target or not user:
            result['error'] = 'no window'
            return
        # A toolkit draws into child windows of the client window; events and pictures go to the deepest one.
        def deepest(w):
            kids = w.query_tree().children
            return deepest(kids[-1]) if kids else w
        time.sleep(1.5)
        rnd = random.Random(7)

        def user_acts():
            activate(user)
            # Right of the target window, clear of the dock.
            move(880 + rnd.randrange(80), 150 + rnd.randrange(100))
            button(True)
            button(False)
            time.sleep(0.05)
            return active() == user.id

        counts = dict.fromkeys(('userWasFront', 'brought', 'dragged', 'restored', 'pointer', 'userUntouched', 'all'), 0)
        times = []
        for _ in range(100):
            ready = user_acts()
            start_pointer = (30 + rnd.randrange(900), 600 + rnd.randrange(100))
            move(*start_pointer)
            time.sleep(0.02)
            user_lines, target_lines = len(lines(logs['user'])), len(lines(logs['target']))
            began = time.time()
            a = (40 + rnd.randrange(200), 140 + rnd.randrange(100))
            b = (300 + rnd.randrange(250), 260 + rnd.randrange(150))
            brought = ready and activate(target)
            ok = False
            if brought:
                ox, oy = origin(target)
                move(ox + a[0], oy + a[1])
                time.sleep(0.008)
                button(True)
                time.sleep(0.008)
                for k in range(1, 17):
                    move(ox + a[0] + (b[0] - a[0]) * k // 16, oy + a[1] + (b[1] - a[1]) * k // 16)
                    time.sleep(0.002)
                time.sleep(0.008)
                button(False)
                ok = dragged(logs['target'], target_lines, a, b)
            restored = activate(user)
            move(*start_pointer)
            time.sleep(0.01)
            back = pointer() == start_pointer
            times.append(int((time.time() - began) * 1000))
            clean = len(lines(logs['user'])) == user_lines
            for name, value in (('userWasFront', ready), ('brought', brought), ('dragged', ok), ('restored', restored), ('pointer', back),
                                ('userUntouched', clean), ('all', ready and brought and ok and restored and back and clean)):
                counts[name] += bool(value)
        times.sort()

        # XSendEvent to the toolkit's own window and to its deepest child; the picture read straight from the covered
        # window and from the compositor's off-screen pixmap of it.
        composite.query_version(d)
        inner = deepest(target)

        def red(drawable):
            try:
                img = drawable.get_image(20, 20, 120, 80, X.ZPixmap, 0xffffffff)
                data = img.data if isinstance(img.data, bytes) else img.data.encode('latin1')
                mid = (40 * 120 + 60) * 4
                return data[mid + 2] > 200 and data[mid + 1] < 60 and data[mid] < 60
            except Exception as error:
                result['pictureError'] = str(error)[:200]
                return False

        posted = dict.fromkeys(('toplevel', 'child'), 0)
        pictures = dict.fromkeys(('window', 'pixmap'), 0)
        for i in range(100):
            activate(user)
            for name, w in (('toplevel', target), ('child', inner)):
                n = len(lines(logs['target']))
                a, b = (60 + i, 150), (400, 200 + i)
                send_drag(w, a, b)
                if dragged(logs['target'], n, a, b) and active() == user.id:
                    posted[name] += 1
            pictures['window'] += red(target)
            try:
                pictures['pixmap'] += red(composite.name_window_pixmap(target))
            except Exception as error:
                result['pixmapError'] = str(error)[:200]
        result.update({'of100': counts, 'msMedian': times[50], 'msMax': times[-1], 'behindOf100': {'sentDrag': posted, 'coveredPicture': pictures}, 'childWindows': inner.id != target.id})
    finally:
        for p in procs:
            p.kill()
        print(json.dumps(result))


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] in ('target', 'user'):
        window(sys.argv[1], sys.argv[2])
    else:
        drive(os.path.dirname(os.path.abspath(__file__)))
