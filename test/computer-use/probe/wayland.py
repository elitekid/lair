"""Step 0 of the Linux runner, GNOME Wayland session: what an ordinary process can do to a covered window.
Accessibility press and text entry, and every way to ask for the window to come forward without an extension.

Roles: wayland.py (driver), wayland.py target <log>, wayland.py user <log>.
"""
import json
import os
import subprocess
import sys
import time

APP = 'dev.lair.ProbeTarget'


def window(role, log):
    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('Gdk', '3.0')
    from gi.repository import Gio, Gtk

    out = open(log, 'a', buffering=1)

    def build(app):
        if app.get_windows():
            app.get_windows()[0].present()
            return
        win = Gtk.ApplicationWindow(application=app, title='lair-probe-' + role)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        button = Gtk.Button(label='Probe button')
        button.connect('clicked', lambda *_: out.write('clicked\n'))
        entry = Gtk.Entry()
        entry.connect('changed', lambda e: out.write('text ' + e.get_text() + '\n'))
        box.pack_start(button, False, False, 0)
        box.pack_start(entry, False, False, 0)
        win.add(box)
        win.set_default_size(500, 300)
        win.connect('notify::is-active', lambda w, _: out.write('active %d\n' % w.is_active()))
        win.show_all()
        if role == 'user':
            win.maximize()

    app = Gtk.Application(application_id=APP if role == 'target' else 'dev.lair.ProbeUser', flags=Gio.ApplicationFlags.FLAGS_NONE)
    app.connect('activate', build)
    app.run([])


def lines(path):
    try:
        with open(path) as f:
            return f.read().split('\n')[:-1]
    except FileNotFoundError:
        return []


def drive(directory):
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi, Gio, GLib

    logs = {r: os.path.join(directory, r + '.log') for r in ('target', 'user')}
    for p in logs.values():
        if os.path.exists(p):
            os.remove(p)
    me = os.path.abspath(__file__)
    procs = [subprocess.Popen([sys.executable, me, 'target', logs['target']])]
    time.sleep(2)
    procs.append(subprocess.Popen([sys.executable, me, 'user', logs['user']]))
    time.sleep(3)
    result = {}

    def walk(node):
        yield node
        for i in range(node.get_child_count()):
            child = node.get_child_at_index(i)
            if child:
                yield from walk(child)

    def frame(pid):
        desktop = Atspi.get_desktop(0)
        for i in range(desktop.get_child_count()):
            app = desktop.get_child_at_index(i)
            if app and app.get_process_id() == pid:
                return app.get_child_at_index(0)
        return None

    def active(node):
        node.clear_cache()
        return node.get_state_set().contains(Atspi.StateType.ACTIVE)

    try:
        target, user = frame(procs[0].pid), frame(procs[1].pid)
        if not target or not user:
            result['error'] = 'no window in accessibility'
            return
        result['userActive'] = active(user)
        result['targetActive'] = active(target)
        nodes = list(walk(target))
        button = next(n for n in nodes if n.get_name() == 'Probe button')
        entry = next(n for n in nodes if n.get_role() == Atspi.Role.TEXT)
        pressed = 0
        for _ in range(100):
            n = lines(logs['target']).count('clicked')
            button.get_action_iface().do_action(0)
            end = time.time() + 0.5
            while time.time() < end and lines(logs['target']).count('clicked') == n:
                time.sleep(0.005)
            pressed += lines(logs['target']).count('clicked') == n + 1
        typed = 0
        for i in range(100):
            text = '한글 %d' % i
            entry.get_editable_text_iface().set_text_contents(text)
            end = time.time() + 0.5
            while time.time() < end and ('text ' + text) not in lines(logs['target'])[-3:]:
                time.sleep(0.005)
            typed += ('text ' + text) in lines(logs['target'])[-3:]
        result['coveredPress'] = pressed
        result['coveredText'] = typed
        result['stillCovered'] = active(user) and not active(target)

        attempts = {}
        ext = button.get_component_iface()
        attempts['atspiGrabFocus'] = bool(ext.grab_focus()) if ext else False
        time.sleep(1)
        attempts['atspiGrabFocus'] = active(target)
        try:
            bus = Gio.bus_get_sync(Gio.BusType.SESSION)
            bus.call_sync(APP, '/' + APP.replace('.', '/'), 'org.freedesktop.Application', 'Activate',
                          GLib.Variant('(a{sv})', ({},)), None, Gio.DBusCallFlags.NONE, 3000, None)
            time.sleep(1.5)
            attempts['dbusActivate'] = active(target)
        except Exception as error:
            attempts['dbusActivate'] = str(error)[:200]
        result['broughtForward'] = attempts
    except Exception as error:
        result['error'] = repr(error)[:300]
    finally:
        for p in procs:
            p.kill()
        print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] in ('target', 'user'):
        window(sys.argv[1], sys.argv[2])
    else:
        drive(os.path.dirname(os.path.abspath(__file__)))
