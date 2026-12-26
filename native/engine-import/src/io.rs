// Signature checks for pruvc only. The addon links system.rs.
#[derive(Clone, Debug)]
pub struct Meta {
    pub kind: i64,
    pub size: i64,
    pub time: f64,
    pub id: String,
}
#[derive(Clone, Debug)]
pub struct Row {
    pub id: String,
    pub directory: String,
    pub title: String,
    pub updated: f64,
    pub messages: i64,
}
pub fn absolute(s: &str) -> bool { unreachable!() }
pub fn parent(s: &str) -> String { unreachable!() }
pub fn join(a: &str, b: &str) -> String { unreachable!() }
pub fn windows() -> bool { unreachable!() }
pub fn under_home(a: &str, b: &str) -> bool { unreachable!() }
pub fn lower(s: &str) -> String { unreachable!() }
pub fn env(s: &str) -> String { unreachable!() }
pub fn cancelled() -> bool { unreachable!() }
pub struct Halt;
pub fn halt() -> Halt { unreachable!() }
pub fn halted(flag: &Halt) -> bool { unreachable!() }
pub fn alive(pid: i64) -> bool { unreachable!() }
pub fn database(path: &str) -> bool { unreachable!() }
pub fn query(sql: &str, a: &str, b: &str, texts: i64, slot: i64, limit: i64, err: &mut i64) -> Vec<Row> { unreachable!() }
pub fn scan(id: &str, directory: &str, title: &str, updated: f64) { unreachable!() }
pub fn stat(s: &str) -> Option<Meta> { unreachable!() }
pub fn entries(s: &str, err: &mut i64) -> Vec<String> { unreachable!() }
pub fn canonical(s: &str) -> String { unreachable!() }
pub fn open_input(s: &str) -> Option<Meta> { unreachable!() }
pub fn create(s: &str) -> bool { unreachable!() }
pub fn close() { unreachable!() }
pub fn buffer(n: i64) -> bool { unreachable!() }
pub fn fill(at: i64, from: i64, n: i64) -> bool { unreachable!() }
pub fn pump() -> i64 { unreachable!() }
pub fn mkdir(s: &str, parents: bool) -> bool { unreachable!() }
pub fn move_path(a: &str, b: &str) -> i64 { unreachable!() }
pub fn remove_tree(s: &str) -> bool { unreachable!() }
pub fn take_input() -> Option<Vec<u8>> { unreachable!() }
#[derive(Clone, Debug)]
pub struct Look {
    pub kind: i64,
    pub size: i64,
    pub time: f64,
}
pub fn look(s: &str) -> Option<Look> { unreachable!() }
pub fn follows(s: &str) -> bool { unreachable!() }
pub fn children(s: &str, err: &mut i64) -> Vec<String> { unreachable!() }
pub fn slurp(s: &str, max: i64) -> Option<Vec<u8>> { unreachable!() }
pub fn resolve(a: &str, b: &str) -> String { unreachable!() }
pub fn basename(s: &str) -> String { unreachable!() }
