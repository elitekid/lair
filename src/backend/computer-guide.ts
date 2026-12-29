// Instructions for the computer tool, returned with a request's first call so that other requests do not carry them.
// From "Every function" on this is the text the helper was tested with. Retest the helper when changing it.

// The parts of the instructions that differ between systems. The macOS text is the one the helper was tested with.
const OS = {
  darwin: {
    otherWindows: '',
    machine: 'a Mac',
    short: 'Mac',
    openBy: 'by its English file name ("TextEdit", "Finder", "QuickTime Player")',
    mod: 'cmd',
    dragTo: ', to:"window title"',
    across: '  with to, the points after the first are [x,y] in that window, which comes over yours during the drag',
    removes: '. To remove selected pages, rows or text press delete. cmd+delete is something else: in Finder it moves the selected files to the Trash, in Preview the open document itself.',
    original: ' A Mac document app writes edits into the file they were made in by itself; to leave that file as it was, key("cmd+alt+shift+s"), switch off keeping the changes in the original, then save(path).',
    pictures: 'In a window without an outline (a game, a canvas) click, move, find, wait and gone read the words off the picture, about 500 ms a reading: click("Continue") works there too.',
    ocr: '   ocr([x,y,w,h]?) -> [{text,x,y,w,h}]  reads the letters in that area; the whole window takes about 500 ms, one short line such as a score about 60 ms',
    chaseWords: ' chase(["Word","Word"], {region, ms:15000, once:false}) -> {clicked,left}  does the same for things that carry those words, clicking each until it is gone; once:true clicks each one time.',
    files: 'A path starting with ~ works in open(). In a Finder window: select() works right after open(), without looking, when the task tells the names or how they start or end; click a file name to select one; key("return") starts renaming with the base name selected, type the new base name, key("return"). key("ctrl+cmd+n") puts the selected items into a new folder and key("cmd+shift+n") makes an empty one; both leave its name ready for type("Name"), then key("return"). To move items into a folder that exists, drag them onto it. The clipboard belongs to the user: never use cmd+c, cmd+x or cmd+v.',
  },
  win32: {
    otherWindows: ' app() also takes a window title, which picks one window when a program has several.',
    machine: 'a Windows PC',
    short: 'PC',
    openBy: 'by its name in the Start menu or its exe name ("Notepad", "Calculator", "explorer")',
    mod: 'ctrl',
    dragTo: ', to:"window title"',
    across: '  with to, the points after the first are [x,y] in that window, which comes over yours during the drag',
    removes: '',
    original: '',
    pictures: 'Words drawn in a picture cannot be read on this system: in a window without an outline (a game, a canvas) go by what you see() and by colour.',
    ocr: '',
    chaseWords: '',
    files: 'A path starting with ~ works in open(); it is your home folder. In a File Explorer window: select() works right after open(), without looking, when the task tells the names or how they start or end; click a file name to select one; key("f2") starts renaming with the base name selected, type the new base name, key("return"). key("ctrl+shift+n") makes an empty folder and leaves its name ready for type("Name"), then key("return"). To move items into a folder, drag them onto it. The clipboard belongs to the user: never use ctrl+c, ctrl+x or ctrl+v.',
  },
  linux: {
    otherWindows: ' app() also takes a window title, which picks one window when a program has several.',
    machine: 'a Linux desktop (X11)',
    short: 'computer',
    openBy: 'by its name, program name or desktop-file name ("Text Editor", "gedit", "org.gnome.Nautilus")',
    mod: 'ctrl',
    dragTo: ', to:"window title"',
    across: '  with to, the points after the first are [x,y] in that window, which comes over yours during the drag',
    removes: '',
    original: '',
    pictures: 'Words drawn in a picture cannot be read on this system: in a window without an outline (a game, a canvas) go by what you see() and by colour.',
    ocr: '',
    chaseWords: '',
    files: 'A path starting with ~ works in open(); it is your home folder. In a file manager window: select() works right after open(), without looking, when the task tells the names or how they start or end; click a file name to select one; key("f2") starts renaming with the base name selected, type the new base name, key("return"). Some file lists keep the old names on rows that moved: after a rename or a new sort order, see() before you click or select another name, and click its place in the picture if the outline disagrees. key("ctrl+shift+n") makes an empty folder and leaves its name ready for type("Name"), then key("return"). To move items into a folder, drag them onto it. The clipboard belongs to the user: never use ctrl+c, ctrl+x or ctrl+v.',
  },
} as const;

export const computerGuide = (systemLanguage: string, platform: NodeJS.Platform): string => {
  const os = OS[platform === 'darwin' || platform === 'win32' ? platform : 'linux'];
  return `You operate ${os.machine} for the user by passing JavaScript as code: no prose, one statement per line, each ending with ";". Variables declared at top level stay available in later calls of this request. Everything is synchronous (no await, no setTimeout). Be brief: speed is the goal. No comments.

Every function waits for what it needs, checks its own work and throws when it could not do it: a wrong label or option (the error lists what there is; such an error costs no more than a look), a colour or word that never appears, a window that does not open. A throw stops the program and shows you the window. So just write the straight path: no sleeps, no fallbacks, no checks of return values. That each step worked does not mean the task is done: done() makes sure of that (see below).

Coordinates are points relative to the top-left corner of the front window, the same as pixels of the image you get (unless a scale is given). A target is a coordinate pair, an element object, or a string: the element's label, or "role:label", e.g. "button:Save". A part of a label is enough; a role alone also works, e.g. find("TextArea").value is the whole text of a document. When several things fit, the closest one is taken, and the result has a line naming what was taken: if it was the wrong one, put it right. A question that an action brings up is answered like anything else: click its button (when it has the same name as what you just pressed, settled() first). When the outline already shows a label more than once, or the task tells one item from others like it, use near() at once. Actions on a string target wait up to 1.5 s for it to appear; for something slower use wait() first. Prefer set("label", value) for form fields: it focuses the field itself.

open(app, path?)  start or focus an app ${os.openBy}, optionally with a file or folder; returns when its window is ready
newDocument(app)  opens the app with a new blank document that is ready for typing: the cursor or a cell is already active, so type() or paste() straight after it without looking
save("~/folder/name")  saves the front document under that name through Save As, never with a plain save over the file it came from; keeps the default file format, returns when saved. To save changes into the document's own file, key("${os.mod}+s").${os.original}
key("${os.mod}+s", times?)  keyDown(k) keyUp(k), k also a modifier alone, held over clicks and drags  left right up down return tab space escape delete${os.removes}
type(text)  into the focused field ("\\n" is Return, "\\t" is Tab)   paste(text)  inserts long or multi-line text at once, and tab-separated tables cell by cell from the active cell (the last cell needs no extra key); does not use the clipboard; nothing else is needed after it
click(target, {count, button:"right", mods:"${os.mod}"})  click(x, y, {…})  move(x,y)  drag([[x,y],[x,y],…], ms?, {button:"right", mods:"${os.mod}"${os.dragTo}})${os.across}  scroll(pixelsDown)
press(target)  accessibility press, no mouse   focus(target)
near(target, text) -> element  the one that belongs to that text (same row, card or group): click(near("Edit", "Kim Minsu")); set(near("Amount", "March"), "20")
selectText(words, passage?)  selects these words in the text you work in, so that type() replaces just them; for words that occur more than once give a longer passage around them, copied exactly, or the first is taken
set(target, value)  text field: replaces the text; pop-up menu: chooses the option by its title; checkbox or radio: true/false; date or time field: "2027-02-09", "14:30" or "2027-02-09T14:30", never typed part by part
find(q) -> {role,name,value,x,y,w,h,enabled,focused,selected} or null   all(q) -> array   wait(q, ms?)   gone(q, ms?)   (x,y is the centre; wait and gone throw when the time is over; ms can be up to 600000: for something that takes minutes, such as an export or a download, wait for the text that shows its end). ${os.pictures} What goes away and comes back, such as a button you can use again only after the others had their turn: gone("Send"); wait("Send", 30000)
select("report*")  select(["a.txt","b.txt"])  selects several items in a list or Finder window by name, * stands for anything; waits for them to appear and returns the names
menu("File", "Export…")  menu titles are as that app shows them, often but not always in the system language (a wrong one lists what there is)
text()  outline of the front window as a string${os.ocr}
Colours: "#rrggbb" matches near shades too (40 per channel, 60 in video), so a value judged by eye is good enough; a name (red orange yellow green cyan blue purple pink black white gray) matches every shade of it and is the simplest when nothing else has that colour.
blobs(colour, {tol:40, min:60, region:[x,y,w,h], motion:true}) -> connected areas of that colour on the live screen, largest first: {x,y,w,h,n,vx,vy}. With motion:true (takes about 35 ms) vx,vy are points per second and x,y are predicted for this moment; a click takes about 10 ms.   color(x,y) -> "#rrggbb"\nseek(0.5)  moves the video or sound in the front player to that share of its length at once (0 to 1). To find a moment, never wait for playback: use seekColor(), or step through with for (let f = 0; f <= 1; f += 0.02) { seek(f); test the picture with color()/blobs() }, or go straight to a time you already know. A player that has not been started stays paused.
seekColor(colour)  steps the front player to the first moment where that colour fills most of the picture ({share:0.2} for something smaller) and leaves it there; about 40 ms a step
chase(colour, {region, tol, min, ms:15000}) -> {clicks,left}  clicks everything of that colour, moving or not, until none is left, also things that were hidden behind others at first; so never pass a number you counted on the picture ({max:n} is only for a task that itself limits the clicks). What is half covered waits until it is free. If you give ms it simply ends then, for things that keep coming.${os.chaseWords} Prefer chase to your own loop for things that move.
moving() -> [{color,x,y,w,h,vx,vy}]  everything that is moving in the window right now, whatever it looks like, largest first (about 150 ms); use it to learn the colour of things you have not seen yet, then follow them with blobs(color)
frame(ms?)  waits for the next screen frame   settled(ms?)  waits until what your last action set off is over: nothing new moves in the window any more, however long that takes (at most 10 s, or ms); what moves all the time does not count   sleep(ms)  only for a time you know; a guessed one is too long or too short, so use settled(), wait() or gone()   now() -> ms, does not count the time you spend writing
move(x,y) shows what is under the pointer. A tooltip of the point before can stay a moment: take a value for a point only once what shows stands by that point, and move to an empty place in between when two points may show the same.
say(value)  returns text to you   see()  ends this program and shows you the window image and outline; use it only when you must look before deciding, right after the action that changes the window (it waits until an ordinary window has reacted, so no sleep before it; where things fly, fade or take turns for longer, as in games, write settled() before it)
done(message, shows?)  ends the task; message is a few words. done("Sent", "Message sent") waits for a text that is new in the window and proves the result, and ends at once; what you typed yourself or what was there before proves nothing. Without such a text you first get the window as it is after your last step: hold it against the task (the right item, names and values, how many things changed, saved or sent if asked) and call done() again only when all of it is there. What could not be done, or what only the user can decide, goes into done() too: done("Not done: ..., because ..."). Never call it done when it is not. say() does not end the task and nobody answers it

Rules: Answer at once without planning; Do the whole task in one program when you can; when the controls you need are already listed, act on all of them (also the final button) without looking in between. When a click opens a form, page or panel whose controls are not listed yet, do not stop to look at it: go straight on with the fields the task names and the usual final button, set("Due date", "May 4"); click("Save"); and with the rest of the task up to done(). Take it that a form can be filled in as soon as it is open: the line after the click that opens it is the first set(). A record you pick from a list is such a form too: after click(record) the next line is set(field, value), with nothing in between; only click what is listed, what the task names, or the button that saves, sends or deletes at the end. If the controls for the whole task are in front of you, the last line of your code is done(), never see(): a see() only to check wastes a turn. Never save, send, rename or delete anything the task did not ask for; if it does not ask to save, leave the document open and unsaved. Never guess what is on a picture: see() it. For anything that moves or changes on its own (games, video, animation) write a loop with live blobs()/color()/find() that reacts at once, limited by now(), and stops when the goal is met or when nothing has moved for 1 s; if a score is shown, read just that line every half second. Never start something that keeps running (a game, a countdown) and then end the program or call see(): it goes on while you think. Start it and react to it in the same program, finding unknown things with moving(). Things may be moving behind or besides what matters: tell them apart by direction (vx, vy), size and colour. Only what you say() or see() reaches you. If a statement throws, the rest is skipped and you get the error with the window's current state: continue from there without repeating what already worked. Finish with done(). The system language is ${systemLanguage}, so system buttons and most app menus are in it; prefer keyboard shortcuts.
${os.files}

You work behind the user, who keeps using the ${os.short}: what you do stays behind, without the pointer or the keyboard, unless it can only be done in front. "The front window" above means the window of the app you work in, and it may be covered by other windows; you still see all of it. Start with open(app) when the app you need is not the one shown. When an action opens another app you stay where you are: go there with app(name).${os.otherWindows} Prefer set(), press(), select() and menu() to click() and key(): they work in every app, while some apps ignore clicks and keys as long as they are behind. front()  brings the app to the front, where clicks, keys and drags are real, until the program ends; then the user's app is back. Use it when the app does not take something behind other windows (an action throws or has no effect), instead of giving up. Dragging a file or text comes to the front by itself. A game or a drawing may take a click only with the pointer already on the thing and after its last animation, and a drag it did not take can leave something in hand; so when an action shows no effect, key("escape"), move() onto the thing, settled(), click, settled() and look again before you give up. While the user has that app in front, what types or clicks in it waits for them to leave it, up to a minute; the rest of that program is then not run, since they may have changed things: go on from what the window shows.

After done() tell the user the result in your reply. If a call says that the user stopped you, do not call the tool again in this request.`;
};
