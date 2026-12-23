# Windows helper for additional Codex accounts.
# PowerShell 5.1. Puts itself in an outer protective Job (KILL_ON_JOB_CLOSE), then starts Codex with CREATE_SUSPENDED and assigns it to an inner Job.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class LairCodexHelper : IDisposable {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const int JobObjectExtendedLimitInformation = 9;
  const int JobObjectBasicAccountingInformation = 1;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint HANDLE_FLAG_INHERIT = 1;
  const uint SYNCHRONIZE = 0x00100000;
  const uint INFINITE = 0xFFFFFFFF;
  const int STILL_ACTIVE = 259;

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateJobObjectW")]
  static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetCurrentProcess();

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")]
  static extern bool CreateProcess(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool PeekNamedPipe(IntPtr hNamedPipe, IntPtr lpBuffer, uint nBufferSize, out uint lpBytesRead, out uint lpTotalBytesAvail, out uint lpBytesLeftThisMessage);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

  readonly object frameLock = new object();
  readonly object stateLock = new object();
  readonly object jobHandleLock = new object();
  readonly object pipeHandleLock = new object();
  readonly Queue<byte[]> stdinQueue = new Queue<byte[]>();
  readonly AutoResetEvent outAckStdout = new AutoResetEvent(false);
  readonly AutoResetEvent outAckStderr = new AutoResetEvent(false);
  readonly TextWriter stdout;

  IntPtr outerJob;
  IntPtr innerJob;
  IntPtr childProcess;
  // PID and start time (UTC Ticks as a decimal string) of the codex root process. Reported to the app in the 'spawned' message.
  int childPid;
  string childStartId;
  IntPtr childStdinWr;
  IntPtr childStdoutRd;
  IntPtr childStderrRd;
  Thread stdoutThread;
  Thread stderrThread;
  Thread waitThread;
  Thread parentWatchThread;
  Thread cleanupThread;
  Thread stdinPumpThread;
  Thread controlPumpThread;
  Timer innerJobForceTimer;

  int workId;
  int childExitCode = -1;
  volatile bool childExited;
  volatile bool drainTimeout;
  volatile bool stdinEnded;
  volatile bool stdinPumpActive;
  volatile bool closing;
  volatile bool childCloseSent;
  volatile bool childDoneSent;
  volatile bool treeSent;
  volatile bool spawnActive;
  volatile bool shutdownRequested;
  volatile bool cleanupStarted;
  readonly ManualResetEvent cleanupDone = new ManualResetEvent(false);
  int cleanupExitCode = 83;

  public bool ShutdownRequested { get { return shutdownRequested; } }

  public void WaitForCleanupComplete() {
    cleanupDone.WaitOne();
  }

  public int CleanupExitCode { get { return cleanupExitCode; } }

  static readonly int ExtendedLimitSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
  static readonly int AccountingSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));

  static long MonoMs() {
    return Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency;
  }

  public LairCodexHelper() {
    stdout = Console.Out;
  }

  public bool Initialize(int parentPid, IntPtr bootstrapOuterJob) {
    if (ExtendedLimitSize != 144) throw new InvalidOperationException("extended-limit-size");
    if (AccountingSize != 48) throw new InvalidOperationException("accounting-size");
    if (bootstrapOuterJob != IntPtr.Zero) {
      outerJob = bootstrapOuterJob;
    } else {
      outerJob = CreateOuterJob();
      if (outerJob == IntPtr.Zero) return false;
      if (parentPid > 0) StartParentWatch(parentPid);
    }
    return true;
  }

  public void StartControlPump() {
    controlPumpThread = new Thread(ControlPumpLoop) { IsBackground = true };
    controlPumpThread.Start();
  }

  void ControlPumpLoop() {
    try {
      TextReader reader = Console.In;
      string line;
      while ((line = reader.ReadLine()) != null) {
        try {
          DispatchLine(line);
        } catch (Exception ex) {
          WriteControl(new Dictionary<string, object> { { "type", "error" }, { "message", ex.Message } });
        }
      }
    } finally {
      BeginShutdown();
    }
  }

  IntPtr CreateOuterJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return IntPtr.Zero;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    IntPtr ptr = Marshal.AllocHGlobal(ExtendedLimitSize);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)ExtendedLimitSize)) {
        CloseHandle(job);
        return IntPtr.Zero;
      }
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) {
      CloseHandle(job);
      return IntPtr.Zero;
    }
    return job;
  }

  void StartParentWatch(int parentPid) {
    IntPtr parentHandle = OpenProcess(SYNCHRONIZE, false, (uint)parentPid);
    if (parentHandle == IntPtr.Zero) return;
    parentWatchThread = new Thread(() => {
      WaitForSingleObject(parentHandle, INFINITE);
      CloseHandle(parentHandle);
      BeginShutdown();
    });
    parentWatchThread.IsBackground = true;
    parentWatchThread.Start();
  }

  int GetJobActiveCount(IntPtr job) {
    if (job == IntPtr.Zero) return -1;
    IntPtr ptr = Marshal.AllocHGlobal(AccountingSize);
    try {
      uint returned;
      if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, ptr, (uint)AccountingSize, out returned)) return -1;
      JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(ptr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
      return (int)info.ActiveProcesses;
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
  }

  int GetOuterJobActiveCount() {
    return GetJobActiveCount(outerJob);
  }

  void WriteControl(object message) {
    lock (frameLock) {
      stdout.WriteLine("@" + SerializeJson(message));
      stdout.Flush();
    }
  }

  static string SerializeJson(object message) {
    var serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
    return serializer.Serialize(message);
  }

  void WriteFrame(string tag, byte[] bytes, int len) {
    lock (frameLock) {
      stdout.WriteLine(tag + "\t" + Convert.ToBase64String(bytes, 0, len));
      stdout.Flush();
    }
  }

  public void EmitReady() {
    WriteControl(new Dictionary<string, object> { { "type", "ready" } });
  }

  static void MakePipe(out IntPtr read, out IntPtr write, bool clearInheritOnRead) {
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.bInheritHandle = true;
    if (!CreatePipe(out read, out write, ref sa, 0)) throw new IOException("pipe");
    if (clearInheritOnRead) SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0);
    else SetHandleInformation(write, HANDLE_FLAG_INHERIT, 0);
  }

  static bool NeedsQuotes(string s) {
    if (string.IsNullOrEmpty(s)) return true;
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v') return true;
    }
    return false;
  }

  static string QuoteArg(string s) {
    if (s == null) return "\"\"";
    if (!NeedsQuotes(s)) return s;
    StringBuilder sb = new StringBuilder();
    sb.Append('"');
    int backslashes = 0;
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\\') {
        backslashes++;
        continue;
      }
      if (c == '"') {
        for (int j = 0; j < backslashes * 2 + 1; j++) sb.Append('\\');
        backslashes = 0;
        sb.Append('"');
      } else {
        for (int j = 0; j < backslashes; j++) sb.Append('\\');
        backslashes = 0;
        sb.Append(c);
      }
    }
    for (int j = 0; j < backslashes * 2; j++) sb.Append('\\');
    sb.Append('"');
    return sb.ToString();
  }

  static string BuildCommandLine(string exe, string[] args) {
    StringBuilder sb = new StringBuilder();
    sb.Append(QuoteArg(exe));
    if (args != null) {
      for (int i = 0; i < args.Length; i++) {
        sb.Append(' ');
        sb.Append(QuoteArg(args[i]));
      }
    }
    return sb.ToString();
  }

  static Dictionary<string, string> MergeSpawnEnv(Dictionary<string, string> spawnEnv) {
    Dictionary<string, string> merged = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (string key in Environment.GetEnvironmentVariables().Keys) {
      string value = Environment.GetEnvironmentVariable(key);
      if (value != null) merged[key] = value;
    }
    if (spawnEnv != null) {
      foreach (KeyValuePair<string, string> kv in spawnEnv) {
        if (kv.Value != null) merged[kv.Key] = kv.Value;
      }
    }
    return merged;
  }

  static IntPtr BuildEnvironmentBlock(Dictionary<string, string> env) {
    StringBuilder sb = new StringBuilder();
    foreach (KeyValuePair<string, string> kv in env) {
      sb.Append(kv.Key);
      sb.Append('=');
      sb.Append(kv.Value);
      sb.Append('\0');
    }
    sb.Append('\0');
    byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
    IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, ptr, bytes.Length);
    return ptr;
  }

  public void HandleSpawn(Dictionary<string, object> msg) {
    if (spawnActive) {
      WriteControl(new Dictionary<string, object> { { "type", "error" }, { "workId", workId }, { "message", "같은 작업 번호가 이미 있다." } });
      return;
    }
    workId = Convert.ToInt32(msg["workId"]);
    string command = Convert.ToString(msg["command"]);
    string cwd = Convert.ToString(msg["cwd"]);
    string[] args = new string[0];
    object rawArgs = msg.ContainsKey("args") ? msg["args"] : null;
    if (rawArgs is object[]) {
      object[] arr = (object[])rawArgs;
      args = new string[arr.Length];
      for (int i = 0; i < arr.Length; i++) args[i] = Convert.ToString(arr[i]);
    } else if (rawArgs is System.Collections.ArrayList) {
      System.Collections.ArrayList list = (System.Collections.ArrayList)rawArgs;
      args = new string[list.Count];
      for (int i = 0; i < list.Count; i++) args[i] = Convert.ToString(list[i]);
    }
    Dictionary<string, string> env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    object rawEnv = msg.ContainsKey("env") ? msg["env"] : null;
    if (rawEnv is Dictionary<string, object>) {
      foreach (KeyValuePair<string, object> kv in (Dictionary<string, object>)rawEnv) env[kv.Key] = Convert.ToString(kv.Value);
    } else if (rawEnv is Dictionary<string, string>) {
      foreach (KeyValuePair<string, string> kv in (Dictionary<string, string>)rawEnv) env[kv.Key] = kv.Value;
    }

    if (!TrySpawn(command, args, cwd, env)) {
      WriteControl(new Dictionary<string, object> { { "type", "spawn-failed" }, { "workId", workId }, { "message", "Codex 연결을 열지 못했어." } });
      return;
    }
    spawnActive = true;
    Dictionary<string, object> spawnedMessage = new Dictionary<string, object> { { "type", "spawned" }, { "workId", workId }, { "pid", childPid } };
    if (childStartId != null) spawnedMessage["startId"] = childStartId;
    WriteControl(spawnedMessage);
  }

  bool TrySpawn(string command, string[] args, string cwd, Dictionary<string, string> env) {
    IntPtr inRd, inWr, outRd, outWr, errRd, errWr;
    MakePipe(out inRd, out inWr, false);
    MakePipe(out outRd, out outWr, true);
    MakePipe(out errRd, out errWr, true);
    childStdinWr = inWr;
    childStdoutRd = outRd;
    childStderrRd = errRd;

    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = (int)STARTF_USESTDHANDLES;
    si.hStdInput = inRd;
    si.hStdOutput = outWr;
    si.hStdError = errWr;

    IntPtr envPtr = BuildEnvironmentBlock(MergeSpawnEnv(env));
    PROCESS_INFORMATION pi;
    string cmdLine = BuildCommandLine(command, args);
    bool ok = CreateProcess(null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, envPtr, cwd, ref si, out pi);
    Marshal.FreeHGlobal(envPtr);
    CloseHandle(inRd);
    CloseHandle(outWr);
    CloseHandle(errWr);
    if (!ok) {
      CleanupChildHandles();
      return false;
    }

    innerJob = CreateInnerJob();
    if (innerJob == IntPtr.Zero || !AssignProcessToJobObject(innerJob, pi.hProcess)) {
      TerminateProcess(pi.hProcess, 1);
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
      CleanupChildHandles();
      if (innerJob != IntPtr.Zero) { CloseHandle(innerJob); innerJob = IntPtr.Zero; }
      return false;
    }

    if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
      TerminateProcess(pi.hProcess, 1);
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
      CleanupChildHandles();
      CloseHandle(innerJob);
      innerJob = IntPtr.Zero;
      return false;
    }

    CloseHandle(pi.hThread);
    childProcess = pi.hProcess;
    childPid = pi.dwProcessId;
    childStartId = null;
    try {
      using (Process started = Process.GetProcessById(pi.dwProcessId)) {
        childStartId = started.StartTime.ToUniversalTime().Ticks.ToString();
      }
    } catch { /* Omit the start time if it cannot be read. */ }
    stdoutThread = new Thread(() => RelayPipe(childStdoutRd, "O", outAckStdout)) { IsBackground = true };
    stderrThread = new Thread(() => RelayPipe(childStderrRd, "E", outAckStderr)) { IsBackground = true };
    waitThread = new Thread(WaitForChild) { IsBackground = true };
    stdoutThread.Start();
    stderrThread.Start();
    waitThread.Start();
    return true;
  }

  IntPtr CreateInnerJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return IntPtr.Zero;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    IntPtr ptr = Marshal.AllocHGlobal(ExtendedLimitSize);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)ExtendedLimitSize)) {
        CloseHandle(job);
        return IntPtr.Zero;
      }
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
    return job;
  }

  void RelayPipe(IntPtr readHandle, string tag, AutoResetEvent ackEvent) {
    byte[] buffer = new byte[8192];
    try {
      while (true) {
        uint avail;
        uint ignored1;
        uint ignored2;
        if (!PeekNamedPipe(readHandle, IntPtr.Zero, 0, out ignored1, out avail, out ignored2)) {
          int err = Marshal.GetLastWin32Error();
          if (err == 109 || err == 233) break;
          drainTimeout = true;
          break;
        }
        if (avail == 0) {
          Thread.Sleep(10);
          continue;
        }
        uint read;
        uint toRead = avail > (uint)buffer.Length ? (uint)buffer.Length : avail;
        if (!ReadFile(readHandle, buffer, toRead, out read, IntPtr.Zero) || read == 0) break;
        WriteFrame(tag, buffer, (int)read);
        if (!ackEvent.WaitOne(30000)) {
          drainTimeout = true;
          break;
        }
      }
    } catch (IOException) {
      drainTimeout = true;
    } finally {
      ClosePipeReadHandle(readHandle);
    }
  }

  void ClosePipeReadHandle(IntPtr readHandle) {
    lock (pipeHandleLock) {
      if (readHandle == IntPtr.Zero) return;
      if (readHandle == childStdoutRd) {
        CloseHandle(childStdoutRd);
        childStdoutRd = IntPtr.Zero;
      } else if (readHandle == childStderrRd) {
        CloseHandle(childStderrRd);
        childStderrRd = IntPtr.Zero;
      } else {
        CloseHandle(readHandle);
      }
    }
  }

  void WaitForChild() {
    if (childProcess == IntPtr.Zero) return;
    WaitForSingleObject(childProcess, INFINITE);
    uint code;
    if (GetExitCodeProcess(childProcess, out code)) childExitCode = (int)code;
    childExited = true;
    StartCleanupOnce();
  }

  void DrainRelayPipes(int budgetMs) {
    long deadline = MonoMs() + budgetMs;
    bool outDone = stdoutThread == null || !stdoutThread.IsAlive;
    bool errDone = stderrThread == null || !stderrThread.IsAlive;
    while (MonoMs() < deadline && (!outDone || !errDone)) {
      if (!outDone && stdoutThread != null) {
        if (stdoutThread.Join(0)) outDone = true;
      } else {
        outDone = true;
      }
      if (!errDone && stderrThread != null) {
        if (stderrThread.Join(0)) errDone = true;
      } else {
        errDone = true;
      }
      if (!outDone || !errDone) Thread.Sleep(10);
    }
    if (!outDone || !errDone) drainTimeout = true;
  }

  void EmitChildClose() {
    if (childCloseSent) return;
    childCloseSent = true;
    WriteControl(new Dictionary<string, object> { { "type", "child-close" }, { "workId", workId }, { "code", childExitCode }, { "signal", null } });
  }

  public void WriteStdin(byte[] chunk) {
    lock (stateLock) { stdinQueue.Enqueue(chunk); }
    EnsureStdinPump();
  }

  public void EndStdin() {
    lock (stateLock) { stdinEnded = true; }
    EnsureStdinPump();
  }

  void EnsureStdinPump() {
    lock (stateLock) {
      if (stdinPumpActive) return;
      stdinPumpActive = true;
    }
    stdinPumpThread = new Thread(PumpStdinLoop) { IsBackground = true };
    stdinPumpThread.Start();
  }

  void PumpStdinLoop() {
    try {
      while (true) {
        byte[] chunk = null;
        bool end = false;
        lock (stateLock) {
          if (stdinQueue.Count > 0) chunk = stdinQueue.Dequeue();
          else if (stdinEnded) end = true;
        }
        if (chunk != null) {
          if (childStdinWr != IntPtr.Zero) {
            uint written;
            if (!WriteFile(childStdinWr, chunk, (uint)chunk.Length, out written, IntPtr.Zero) || written != (uint)chunk.Length) {
              throw new IOException("stdin-write");
            }
          }
          WriteControl(new Dictionary<string, object> { { "type", "stdin-ack" }, { "workId", workId } });
          continue;
        }
        if (end) {
          if (childStdinWr != IntPtr.Zero) {
            CloseHandle(childStdinWr);
            childStdinWr = IntPtr.Zero;
          }
          break;
        }
        if (childExited || closing) break;
        Thread.Sleep(10);
      }
    } finally {
      lock (stateLock) { stdinPumpActive = false; }
    }
  }

  public void HandleOutAck(string stream) {
    if (stream == "E") outAckStderr.Set();
    else outAckStdout.Set();
  }

  public bool DispatchLine(string line) {
    if (line.Length == 0) return true;
    if (line[0] == '@') {
      Dictionary<string, object> msg = ParseJson(line.Substring(1));
      if (msg == null) return true;
      object typeObj;
      if (!msg.TryGetValue("type", out typeObj)) return true;
      string type = Convert.ToString(typeObj);
      if (type == "spawn") { HandleSpawn(msg); return true; }
      if (type == "out-ack") {
        object streamObj;
        string stream = msg.TryGetValue("stream", out streamObj) ? Convert.ToString(streamObj) : "O";
        HandleOutAck(stream);
        return true;
      }
      if (type == "close") { BeginShutdown(); return true; }
      return true;
    }
    if (line.Length > 1 && line[0] == 'I' && line[1] == '\t') {
      if (spawnActive && !closing) {
        byte[] bytes = Convert.FromBase64String(line.Substring(2));
        WriteStdin(bytes);
      }
      return true;
    }
    if (line == "N") {
      if (spawnActive && !closing) EndStdin();
      return true;
    }
    return true;
  }

  static Dictionary<string, object> ParseJson(string json) {
    try {
      var serializer = new System.Web.Script.Serialization.JavaScriptSerializer();
      return serializer.DeserializeObject(json) as Dictionary<string, object>;
    } catch {
      return null;
    }
  }

  void StartCleanupOnce() {
    lock (stateLock) {
      if (cleanupStarted) return;
      cleanupStarted = true;
    }
    cleanupThread = new Thread(RunCleanupWork) { IsBackground = true };
    cleanupThread.Start();
  }

  public void BeginShutdown() {
    if (closing) return;
    closing = true;
    StartCleanupOnce();
  }

  void ArmInnerJobForceTimer() {
    lock (jobHandleLock) {
      if (innerJob == IntPtr.Zero || innerJobForceTimer != null) return;
      IntPtr captured = innerJob;
      innerJobForceTimer = new Timer(_ => ForceTerminateInnerJob(captured), null, 5000, Timeout.Infinite);
    }
  }

  void DisarmInnerJobForceTimer() {
    lock (jobHandleLock) {
      if (innerJobForceTimer != null) {
        innerJobForceTimer.Dispose();
        innerJobForceTimer = null;
      }
    }
  }

  void ForceTerminateInnerJob(IntPtr job) {
    lock (jobHandleLock) {
      if (job == IntPtr.Zero || job != innerJob) return;
      TerminateJobObject(innerJob, 1);
    }
  }

  bool CloseInnerJobHandle() {
    lock (jobHandleLock) {
      DisarmInnerJobForceTimer();
      if (innerJob == IntPtr.Zero) return true;
      long innerDeadline = MonoMs() + 2000;
      while (MonoMs() < innerDeadline) {
        int innerActive = GetJobActiveCount(innerJob);
        if (innerActive == 0) break;
        if (innerActive < 0) break;
        Thread.Sleep(50);
      }
      int finalActive = GetJobActiveCount(innerJob);
      if (finalActive > 0) {
        TerminateJobObject(innerJob, 1);
        Thread.Sleep(50);
        finalActive = GetJobActiveCount(innerJob);
      }
      bool innerGone = (finalActive == 0);
      CloseHandle(innerJob);
      innerJob = IntPtr.Zero;
      return innerGone;
    }
  }

  void RunCleanupWork() {
    try {
      if (!childExited && childProcess != IntPtr.Zero) {
        WaitForSingleObject(childProcess, 500);
        uint code;
        if (GetExitCodeProcess(childProcess, out code) && code != STILL_ACTIVE) {
          childExitCode = (int)code;
          childExited = true;
        }
      }
      if (childExited) {
        lock (jobHandleLock) {
          if (innerJob != IntPtr.Zero) TerminateJobObject(innerJob, 1);
        }
        DrainRelayPipes(2000);
      } else {
        ArmInnerJobForceTimer();
        if (spawnActive) {
          WriteControl(new Dictionary<string, object> { { "type", "killing" }, { "workId", workId } });
          EndStdin();
        }
        if (childProcess != IntPtr.Zero) {
          WaitForSingleObject(childProcess, 7000);
          uint code;
          if (GetExitCodeProcess(childProcess, out code) && code != STILL_ACTIVE) {
            childExitCode = (int)code;
            childExited = true;
          }
        }
        if (childExited) {
          lock (jobHandleLock) {
            if (innerJob != IntPtr.Zero) TerminateJobObject(innerJob, 1);
          }
        }
        DrainRelayPipes(2000);
      }

      EmitChildClose();

      if (!childDoneSent) {
        childDoneSent = true;
        string drain = drainTimeout ? "timeout" : "ok";
        WriteControl(new Dictionary<string, object> { { "type", "child-done" }, { "workId", workId }, { "drain", drain } });
      }

      bool innerGone = CloseInnerJobHandle();

      CleanupChildHandles();
      if (childProcess != IntPtr.Zero) {
        CloseHandle(childProcess);
        childProcess = IntPtr.Zero;
      }

      int outerActive = GetOuterJobActiveCount();
      bool ok = innerGone && outerActive == 1;
      if (!treeSent) {
        treeSent = true;
        WriteControl(new Dictionary<string, object> { { "type", "tree-gone" }, { "workId", workId }, { "ok", ok } });
      }

      cleanupExitCode = ok ? 0 : 83;
      shutdownRequested = true;
    } finally {
      DisarmInnerJobForceTimer();
      cleanupDone.Set();
    }
  }

  void CleanupChildHandles() {
    lock (pipeHandleLock) {
      if (childStdinWr != IntPtr.Zero) { CloseHandle(childStdinWr); childStdinWr = IntPtr.Zero; }
      if (childStdoutRd != IntPtr.Zero) { CloseHandle(childStdoutRd); childStdoutRd = IntPtr.Zero; }
      if (childStderrRd != IntPtr.Zero) { CloseHandle(childStderrRd); childStderrRd = IntPtr.Zero; }
    }
  }

  public void Shutdown() {
    BeginShutdown();
  }

  public void Dispose() {
    CleanupChildHandles();
    if (childProcess != IntPtr.Zero) { CloseHandle(childProcess); childProcess = IntPtr.Zero; }
    if (innerJob != IntPtr.Zero) { CloseHandle(innerJob); innerJob = IntPtr.Zero; }
    if (outerJob != IntPtr.Zero) { CloseHandle(outerJob); outerJob = IntPtr.Zero; }
    outAckStdout.Dispose();
    outAckStderr.Dispose();
    cleanupDone.Dispose();
  }
}
'@

$bootstrapPath = Join-Path $PSScriptRoot 'codex-windows-bootstrap.ps1'
if (-not (Test-Path -LiteralPath $bootstrapPath)) {
  $payload = @{ type = 'setup-failed'; message = 'bootstrap-missing' }
  [Console]::Out.WriteLine("@$($payload | ConvertTo-Json -Compress)")
  exit 82
}
. $bootstrapPath

$parentPid = 0
if ($env:LAIR_CODEX_PARENT_PID -match '^\d+$') { $parentPid = [int]$env:LAIR_CODEX_PARENT_PID }

$rootGuard = $null
try {
  $rootGuard = Initialize-LairCodexBootstrapGuard -parentPid $parentPid
} catch {
  $payload = @{ type = 'setup-failed'; message = $_.Exception.Message }
  [Console]::Out.WriteLine("@$($payload | ConvertTo-Json -Compress)")
  exit 82
}

try {
  Add-Type -TypeDefinition $csharp -ReferencedAssemblies 'System.Web.Extensions' -ErrorAction Stop
} catch {
  $payload = @{ type = 'setup-failed'; message = $_.Exception.Message }
  [Console]::Out.WriteLine("@$($payload | ConvertTo-Json -Compress)")
  exit 82
}

$helper = New-Object LairCodexHelper
if (-not $helper.Initialize($parentPid, $rootGuard.Job)) {
  $payload = @{ type = 'setup-failed'; message = 'outer-job' }
  [Console]::Out.WriteLine("@$($payload | ConvertTo-Json -Compress)")
  exit 82
}
$rootGuard.MarkReady()
$helper.EmitReady()
$helper.StartControlPump()
$helper.WaitForCleanupComplete()
exit $helper.CleanupExitCode
