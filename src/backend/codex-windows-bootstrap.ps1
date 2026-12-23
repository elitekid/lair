# Lair Codex Windows bootstrap guard (PowerShell 5.1, x64 only).
# Reflection.Emit PInvoke + pure IL callbacks. No side effects until Initialize-LairCodexBootstrapGuard is called.
$ErrorActionPreference = 'Stop'

function Initialize-LairCodexBootstrapGuard {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [int]$parentPid
    )

    if ([IntPtr]::Size -ne 8) {
        throw 'LairCodexBootstrapGuard requires x64 (IntPtr.Size must be 8).'
    }
    if ($parentPid -le 0) {
        throw 'parentPid is required and must be positive.'
    }

    $types = Get-LairCodexBootstrapEmittedTypes
    $native = $types.Native
    $guardState = $types.GuardState

    $jobHandle = [IntPtr]::Zero
    $limitPtr = [IntPtr]::Zero
    try {
        $jobHandle = $native::CreateJobObjectW([IntPtr]::Zero, $null)
        if ($jobHandle -eq [IntPtr]::Zero) {
            throw 'CreateJobObjectW failed.'
        }

        $limitPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal(144)
        [System.Runtime.InteropServices.Marshal]::Copy([byte[]]::new(144), 0, $limitPtr, 144)
        [System.Runtime.InteropServices.Marshal]::WriteInt32($limitPtr, 16, 0x2000)

        $setOk = $native::SetInformationJobObject($jobHandle, 9, $limitPtr, [uint32]144)
        if (-not $setOk) {
            [void]$native::CloseHandle($jobHandle)
            $jobHandle = [IntPtr]::Zero
            throw 'SetInformationJobObject(JobObjectExtendedLimitInformation) failed.'
        }

        $assignOk = $native::AssignProcessToJobObject($jobHandle, $native::GetCurrentProcess())
        if (-not $assignOk) {
            [void]$native::CloseHandle($jobHandle)
            $jobHandle = [IntPtr]::Zero
            throw 'AssignProcessToJobObject failed after outer job creation.'
        }

        $guardState::SetJobHandle($jobHandle)

        $parentRaw = $native::OpenProcess([uint32]0x00100000, $false, [uint32]$parentPid)
        if ($parentRaw -eq [IntPtr]::Zero) {
            throw "OpenProcess(SYNCHRONIZE) failed for parentPid $parentPid."
        }

        $parentWaitEvent = New-Object System.Threading.EventWaitHandle(
            $false,
            [System.Threading.EventResetMode]::ManualReset)
        $parentWaitEvent.SafeWaitHandle.Dispose()
        # The public setter is the only way to replace the actual wait target (waitHandle). Changing only the inner field waits on a closed handle number, which fails while the parent is alive if the number is reused.
        $parentWaitEvent.SafeWaitHandle = New-Object Microsoft.Win32.SafeHandles.SafeWaitHandle($parentRaw, $true)

        $parentCallback = [System.Threading.WaitOrTimerCallback][System.Delegate]::CreateDelegate(
            [System.Threading.WaitOrTimerCallback],
            $guardState.GetMethod('OnParentExit', [System.Reflection.BindingFlags]'Public,Static'))

        $registeredWait = [System.Threading.ThreadPool]::RegisterWaitForSingleObject(
            $parentWaitEvent,
            $parentCallback,
            $null,
            [uint32]::MaxValue,
            $true)

        if ($null -eq $registeredWait) {
            throw 'ThreadPool.RegisterWaitForSingleObject failed.'
        }

        $startupCallback = [System.Threading.TimerCallback][System.Delegate]::CreateDelegate(
            [System.Threading.TimerCallback],
            $guardState.GetMethod('OnStartupTimer', [System.Reflection.BindingFlags]'Public,Static'))

        $eofCallback = [System.Threading.TimerCallback][System.Delegate]::CreateDelegate(
            [System.Threading.TimerCallback],
            $guardState.GetMethod('OnEofTimer', [System.Reflection.BindingFlags]'Public,Static'))

        $startupTimer = New-Object System.Threading.Timer($startupCallback, $null, 20000, [System.Threading.Timeout]::Infinite)
        $eofTimer = New-Object System.Threading.Timer($eofCallback, $null, 100, 100)

        $guardStateType = $guardState
        $guard = [PSCustomObject]@{
            Job                = $jobHandle
            registeredwait     = $registeredWait
            parentwaitEvent    = $parentWaitEvent
            startuptimer       = $startupTimer
            EOFtimer           = $eofTimer
        }

        $markReadyBody = {
            [void]$guardStateType.InvokeMember(
                'MarkReadyPhase',
                [System.Reflection.BindingFlags]'Public,Static,InvokeMethod',
                $null,
                $null,
                $null)
            if ($null -ne $this.startuptimer) {
                $this.startuptimer.Dispose()
                $this.startuptimer = $null
            }
            if ($null -ne $this.EOFtimer) {
                $this.EOFtimer.Dispose()
                $this.EOFtimer = $null
            }
        }.GetNewClosure()
        $guard | Add-Member -MemberType ScriptMethod -Name MarkReady -Value $markReadyBody

        return $guard
    }
    catch {
        if ($limitPtr -ne [IntPtr]::Zero) {
            [System.Runtime.InteropServices.Marshal]::FreeHGlobal($limitPtr)
            $limitPtr = [IntPtr]::Zero
        }
        if ($jobHandle -ne [IntPtr]::Zero -and $guardState::GetJobHandle() -eq [IntPtr]::Zero) {
            [void]$native::CloseHandle($jobHandle)
            $jobHandle = [IntPtr]::Zero
        }
        throw
    }
    finally {
        if ($limitPtr -ne [IntPtr]::Zero) {
            [System.Runtime.InteropServices.Marshal]::FreeHGlobal($limitPtr)
        }
    }
}

function Get-LairCodexBootstrapEmittedTypes {
    if ($script:LairCodexBootstrapEmittedTypes) {
        return $script:LairCodexBootstrapEmittedTypes
    }

    $asmName = New-Object System.Reflection.AssemblyName('Lair.Codex.WindowsBootstrap')
    $asmBuilder = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
        $asmName,
        [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
    $modBuilder = $asmBuilder.DefineDynamicModule('Lair.Codex.WindowsBootstrap.Module', $false)

    $nativeTypeBuilder = New-LairCodexBootstrapNativeType $modBuilder
    $nativeType = $nativeTypeBuilder.CreateType()
    $guardStateTypeBuilder = New-LairCodexBootstrapGuardStateType $modBuilder $nativeType
    [void]$guardStateTypeBuilder.CreateType()

    $script:LairCodexBootstrapEmittedTypes = @{
        Native     = $asmBuilder.GetType('Lair.Codex.WindowsBootstrap.Native', $false, $true)
        GuardState = $asmBuilder.GetType('Lair.Codex.WindowsBootstrap.GuardState', $false, $true)
    }
    return $script:LairCodexBootstrapEmittedTypes
}

function New-LairCodexBootstrapPInvoke {
    param(
        [System.Reflection.Emit.TypeBuilder]$TypeBuilder,
        [string]$Name,
        [string]$DllName,
        [type]$ReturnType,
        [type[]]$ParameterTypes,
        [string]$EntryName,
        [System.Runtime.InteropServices.CharSet]$NativeCharSet = [System.Runtime.InteropServices.CharSet]::None
    )

    if (-not $EntryName) { $EntryName = $Name }

    $attrs = [System.Reflection.MethodAttributes]::Public `
        -bor [System.Reflection.MethodAttributes]::Static `
        -bor [System.Reflection.MethodAttributes]::PinvokeImpl

    $method = $TypeBuilder.DefinePInvokeMethod(
        $Name,
        $DllName,
        $EntryName,
        $attrs,
        [System.Reflection.CallingConventions]::Standard,
        $ReturnType,
        $ParameterTypes,
        [System.Runtime.InteropServices.CallingConvention]::Winapi,
        $NativeCharSet)

    $method.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
    return $method
}

function New-LairCodexBootstrapNativeType {
    param([System.Reflection.Emit.ModuleBuilder]$ModuleBuilder)

    $tb = $ModuleBuilder.DefineType(
        'Lair.Codex.WindowsBootstrap.Native',
        [System.Reflection.TypeAttributes]::Public -bor [System.Reflection.TypeAttributes]::Sealed -bor [System.Reflection.TypeAttributes]::BeforeFieldInit)

    $ip = [IntPtr]
    $u32 = [uint32]
    $i32 = [int32]
    $bool = [bool]
    $str = [string]

    New-LairCodexBootstrapPInvoke $tb 'CreateJobObjectW' 'kernel32.dll' $ip @($ip, $str) 'CreateJobObjectW' ([System.Runtime.InteropServices.CharSet]::Unicode) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'SetInformationJobObject' 'kernel32.dll' $bool @($ip, $i32, $ip, $u32) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'AssignProcessToJobObject' 'kernel32.dll' $bool @($ip, $ip) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'GetCurrentProcess' 'kernel32.dll' $ip @() | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'OpenProcess' 'kernel32.dll' $ip @($u32, $bool, $u32) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'CloseHandle' 'kernel32.dll' $bool @($ip) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'GetStdHandle' 'kernel32.dll' $ip @($i32) | Out-Null
    New-LairCodexBootstrapPInvoke $tb 'PeekNamedPipe' 'kernel32.dll' $bool @($ip, $ip, $u32, $ip, $ip, $ip) | Out-Null

    return $tb
}

function New-LairCodexBootstrapGuardStateType {
    param(
        [System.Reflection.Emit.ModuleBuilder]$ModuleBuilder,
        [type]$NativeType
    )

    $tb = $ModuleBuilder.DefineType(
        'Lair.Codex.WindowsBootstrap.GuardState',
        [System.Reflection.TypeAttributes]::Public -bor [System.Reflection.TypeAttributes]::Sealed -bor [System.Reflection.TypeAttributes]::BeforeFieldInit)

    $jobField = $tb.DefineField('_jobHandle', [IntPtr], [System.Reflection.FieldAttributes]::Private -bor [System.Reflection.FieldAttributes]::Static)
    $phaseField = $tb.DefineField('_phase', [int], [System.Reflection.FieldAttributes]::Private -bor [System.Reflection.FieldAttributes]::Static)

    $closeHandle = $NativeType.GetMethod('CloseHandle')
    $getStdHandle = $NativeType.GetMethod('GetStdHandle')
    $peekNamedPipe = $NativeType.GetMethod('PeekNamedPipe')

    $exchangeIntPtr = [System.Threading.Interlocked].GetMethods([System.Reflection.BindingFlags]'Public,Static') |
        Where-Object {
            $_.Name -eq 'Exchange' -and
            $_.GetParameters().Count -eq 2 -and
            $_.GetParameters()[0].ParameterType -eq [IntPtr].MakeByRefType()
        } | Select-Object -First 1

    $compareExchangeInt = [System.Threading.Interlocked].GetMethods([System.Reflection.BindingFlags]'Public,Static') |
        Where-Object {
            $_.Name -eq 'CompareExchange' -and
            $_.GetParameters().Count -eq 3 -and
            $_.GetParameters()[0].ParameterType -eq [int].MakeByRefType()
        } | Select-Object -First 1

    $exchangeInt = [System.Threading.Interlocked].GetMethods([System.Reflection.BindingFlags]'Public,Static') |
        Where-Object {
            $_.Name -eq 'Exchange' -and
            $_.GetParameters().Count -eq 2 -and
            $_.GetParameters()[0].ParameterType -eq [int].MakeByRefType()
        } | Select-Object -First 1

    $intPtrInequality = [IntPtr].GetMethod('op_Inequality', [type[]]@([IntPtr], [IntPtr]))

    $emitCloseJobCore = {
        param($il, $locals, $jobLocal)
        $opCodes = [System.Reflection.Emit.OpCodes]
        $il.Emit($opCodes::Ldsflda, $jobField)
        $il.Emit($opCodes::Ldc_I4_0)
        $il.Emit($opCodes::Conv_I)
        $il.Emit($opCodes::Call, $exchangeIntPtr)
        $il.Emit($opCodes::Stloc, $jobLocal)
        $il.Emit($opCodes::Ldloc, $jobLocal)
        $il.Emit($opCodes::Ldc_I4_0)
        $il.Emit($opCodes::Conv_I)
        $il.Emit($opCodes::Call, $intPtrInequality)
        $brDone = $il.DefineLabel()
        $il.Emit($opCodes::Brfalse_S, $brDone)
        $il.Emit($opCodes::Ldloc, $jobLocal)
        $il.Emit($opCodes::Call, $closeHandle)
        $il.Emit($opCodes::Pop)
        $il.MarkLabel($brDone)
    }

    # static void SetJobHandle(IntPtr handle)
    $setJob = $tb.DefineMethod(
        'SetJobHandle',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @([IntPtr]))
    $il = $setJob.GetILGenerator()
    $il.Emit([System.Reflection.Emit.OpCodes]::Ldarg_0)
    $il.Emit([System.Reflection.Emit.OpCodes]::Stsfld, $jobField)
    $il.Emit([System.Reflection.Emit.OpCodes]::Ret)
    $setJob.DefineParameter(1, [System.Reflection.ParameterAttributes]::None, 'handle') | Out-Null

    # static IntPtr GetJobHandle()
    $getJob = $tb.DefineMethod(
        'GetJobHandle',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [IntPtr],
        @())
    $il = $getJob.GetILGenerator()
    $il.Emit([System.Reflection.Emit.OpCodes]::Ldsfld, $jobField)
    $il.Emit([System.Reflection.Emit.OpCodes]::Ret)

    # static void MarkReadyPhase() — phase 0=starting, 1=ready, 2=cancelled
    $markReady = $tb.DefineMethod(
        'MarkReadyPhase',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @())
    $il = $markReady.GetILGenerator()
    $opCodes = [System.Reflection.Emit.OpCodes]
    $prevLocal = $il.DeclareLocal([int])
    $invalidOpCtor = [System.InvalidOperationException].GetConstructor([type[]]@([string]))
    $il.Emit($opCodes::Ldsflda, $phaseField)
    $il.Emit($opCodes::Ldc_I4_1)
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Call, $compareExchangeInt)
    $il.Emit($opCodes::Stloc, $prevLocal)
    $il.Emit($opCodes::Ldloc, $prevLocal)
    $il.Emit($opCodes::Ldc_I4_2)
    $brOk = $il.DefineLabel()
    $il.Emit($opCodes::Bne_Un_S, $brOk)
    $il.Emit($opCodes::Ldstr, 'Bootstrap guard was cancelled before ready.')
    $il.Emit($opCodes::Newobj, $invalidOpCtor)
    $il.Emit($opCodes::Throw)
    $il.MarkLabel($brOk)
    $il.Emit($opCodes::Ret)

    # private static void CloseJobCore()
    $closeJobCore = $tb.DefineMethod(
        'CloseJobCore',
        [System.Reflection.MethodAttributes]::Private -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @())
    $il = $closeJobCore.GetILGenerator()
    $jobLocal = $il.DeclareLocal([IntPtr])
    & $emitCloseJobCore $il @() $jobLocal
    $il.Emit([System.Reflection.Emit.OpCodes]::Ret)

    # private static void CloseJobIfNotReady()
    $closeIfNotReady = $tb.DefineMethod(
        'CloseJobIfNotReady',
        [System.Reflection.MethodAttributes]::Private -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @())
    $il = $closeIfNotReady.GetILGenerator()
    $opCodes = [System.Reflection.Emit.OpCodes]
    $prevLocal = $il.DeclareLocal([int])
    $il.Emit($opCodes::Ldsflda, $phaseField)
    $il.Emit($opCodes::Ldc_I4_2)
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Call, $compareExchangeInt)
    $il.Emit($opCodes::Stloc, $prevLocal)
    $il.Emit($opCodes::Ldloc, $prevLocal)
    $brClose = $il.DefineLabel()
    $il.Emit($opCodes::Brfalse_S, $brClose)
    $il.Emit($opCodes::Ret)
    $il.MarkLabel($brClose)
    $jobLocal = $il.DeclareLocal([IntPtr])
    & $emitCloseJobCore $il @() $jobLocal
    $il.Emit($opCodes::Ret)

    # public static void OnParentExit(object state, bool timedOut)
    $onParent = $tb.DefineMethod(
        'OnParentExit',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @([object], [bool]))
    $il = $onParent.GetILGenerator()
    $il.Emit([System.Reflection.Emit.OpCodes]::Call, $closeJobCore)
    $il.Emit([System.Reflection.Emit.OpCodes]::Ret)

    # public static void OnStartupTimer(object state)
    $onStartup = $tb.DefineMethod(
        'OnStartupTimer',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @([object]))
    $il = $onStartup.GetILGenerator()
    $il.Emit([System.Reflection.Emit.OpCodes]::Call, $closeIfNotReady)
    $il.Emit([System.Reflection.Emit.OpCodes]::Ret)

    # public static void OnEofTimer(object state)
    $onEof = $tb.DefineMethod(
        'OnEofTimer',
        [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static,
        [System.Reflection.CallingConventions]::Standard,
        [void],
        @([object]))
    $il = $onEof.GetILGenerator()
    $opCodes = [System.Reflection.Emit.OpCodes]
    $il.Emit($opCodes::Ldsfld, $phaseField)
    $brContinue = $il.DefineLabel()
    $il.Emit($opCodes::Brfalse_S, $brContinue)
    $il.Emit($opCodes::Ret)
    $il.MarkLabel($brContinue)

    $stdinLocal = $il.DeclareLocal([IntPtr])
    $il.Emit($opCodes::Ldc_I4, -10)
    $il.Emit($opCodes::Call, $getStdHandle)
    $il.Emit($opCodes::Stloc, $stdinLocal)
    $il.Emit($opCodes::Ldloc, $stdinLocal)
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Conv_I)
    $il.Emit($opCodes::Call, $intPtrInequality)
    $brPeek = $il.DefineLabel()
    $il.Emit($opCodes::Brtrue_S, $brPeek)
    $il.Emit($opCodes::Call, $closeIfNotReady)
    $il.Emit($opCodes::Ret)
    $il.MarkLabel($brPeek)

    $il.Emit($opCodes::Ldloc, $stdinLocal)
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Conv_I)   # lpBuffer = IntPtr.Zero
    $il.Emit($opCodes::Ldc_I4_0) # nBufferSize = 0
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Conv_I)   # lpBytesRead = IntPtr.Zero
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Conv_I)   # lpTotalBytesAvail = IntPtr.Zero
    $il.Emit($opCodes::Ldc_I4_0)
    $il.Emit($opCodes::Conv_I)   # lpBytesLeftThisMessage = IntPtr.Zero
    $il.Emit($opCodes::Call, $peekNamedPipe)
    $brOk = $il.DefineLabel()
    $il.Emit($opCodes::Brtrue_S, $brOk)
    $il.Emit($opCodes::Call, $closeIfNotReady)
    $il.Emit($opCodes::Ret)
    $il.MarkLabel($brOk)
    $il.Emit($opCodes::Ret)

    return $tb
}
