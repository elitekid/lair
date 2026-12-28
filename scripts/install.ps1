# irm https://updates.lair.one/install.ps1 | iex
# Keep the script ASCII for Windows PowerShell 5.1. Run in a child scope even under iex.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'Lair setup requires Windows on x64 or ARM64.'
    }
    if ($PSVersionTable.PSVersion -lt [version]'5.1') {
        throw 'Lair setup requires Windows PowerShell 5.1 or PowerShell 7.'
    }

    # Query the CPU through Windows, since an emulated process can report AMD64 on ARM.
    $cpus = @(Get-CimInstance -ClassName Win32_Processor -Property Architecture)
    $arch = $null
    if ([Environment]::Is64BitOperatingSystem -and $cpus.Count -gt 0) {
        # Win32_Processor.Architecture: 9 is x64, 12 is ARM64.
        if (@($cpus | Where-Object { $_.Architecture -ne 9 }).Count -eq 0) {
            $arch = 'x64'
            $label = 'x64'
        } elseif (@($cpus | Where-Object { $_.Architecture -ne 12 }).Count -eq 0) {
            $arch = 'arm64'
            $label = 'ARM64'
        }
    }
    if (-not $arch) {
        throw 'Lair setup requires 64-bit Windows on an x64 or ARM64 CPU. Other CPUs and 32-bit Windows are unsupported.'
    }
    $platform = "win32-$arch"

    $root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Lair'
    $registration = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Lair'

    function Test-LairFreshInstall {
        if (Get-Process | Where-Object { $_.ProcessName -in 'Lair', 'LairPreview' }) {
            Write-Host 'Lair is running. Use its built-in updater, or close the portable app before installing.'
            return $false
        }
        # NSIS can follow InstallLocation to a custom directory and replace an existing app.
        if (Test-Path -LiteralPath $registration) {
            Write-Host 'Lair is already registered. Use the built-in updater or check Installed apps in Windows Settings.'
            return $false
        }
        if ((Test-Path -LiteralPath $root) -and
            (-not (Test-Path -LiteralPath $root -PathType Container) -or
             (Get-ChildItem -LiteralPath $root -Force | Select-Object -First 1))) {
            Write-Host "Setup left $root unchanged. Check the existing files or use Lair's built-in updater."
            return $false
        }
        if (Get-CimInstance -ClassName Win32_Process -Filter "Name='powershell.exe'" |
            Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'Lair Updates.*helper-' }) {
            Write-Host 'Lair is updating. Wait for the update to finish.'
            return $false
        }
        return $true
    }

    if (-not (Test-LairFreshInstall)) { return }

    $base = 'https://updates.lair.one'
    $signer = 'F0AF6D39C7D606F76FB5AB9D9106A8E6A240E01F'
    $web = @{ UseBasicParsing = $true; MaximumRedirection = 0; TimeoutSec = 60 }
    $temp = New-Item -ItemType Directory -Path ([IO.Path]::GetTempPath()) -Name ("lair-" + [guid]::NewGuid())
    try {
        # The feed only locates the release. Its signature does not cover setup.exe.
        $feedPath = Join-Path $temp.FullName 'lair.json'
        Invoke-WebRequest @web -Uri "$base/lair.json" -OutFile $feedPath
        $feed = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($feedPath))
        if (1 -ne $feed.format -or
            $feed.payload -isnot [string] -or $feed.signature -isnot [string] -or
            $feed.signature -cnotmatch '\A[A-Za-z0-9+/]{86}==\z') {
            throw 'Unexpected Lair release feed format.'
        }
        $release = ConvertFrom-Json -InputObject $feed.payload
        $version = $release.version
        $asset = $release.assets.$platform
        # An x64 build is never substituted on ARM64.
        if ($arch -eq 'arm64' -and $null -eq $asset) {
            throw 'The current Lair release has no Windows ARM64 build.'
        }
        $build = $asset.build
        if ($version -isnot [string] -or $version -cnotmatch '\A(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}\z' -or
            $build -isnot [string] -or $build -cnotmatch '\A[0-9]{8}T[0-9]{6}Z-[a-f0-9]{10}\z') {
            throw "Missing or invalid Lair release for Windows $label."
        }

        $name = "Lair-$version-$platform-setup.exe"
        $url = "$base/$platform/setup/$build/$name"
        $setup = Join-Path $temp.FullName $name
        Invoke-WebRequest @web -Uri "$url.sha256" -OutFile "$setup.sha256"
        $checksum = [IO.File]::ReadAllText("$setup.sha256")
        $pattern = '\A([0-9a-fA-F]{64})  ' + [regex]::Escape($name) + '(?:\r?\n)?\z'
        if ($checksum -cnotmatch $pattern) {
            throw 'Invalid Lair SHA-256 file or unexpected installer name.'
        }
        $expected = $Matches[1]

        Write-Host "Downloading Lair $version for Windows $label..."
        $web.TimeoutSec = 1800
        Invoke-WebRequest @web -Uri $url -OutFile $setup
        # Deny writes and replacement from the first hash read through execution.
        $file = [IO.File]::Open($setup, 'Open', 'Read', 'Read')
        try {
            if ((Get-FileHash -InputStream $file -Algorithm SHA256).Hash -ne $expected) {
                throw 'Lair installer SHA-256 mismatch. Setup was not started.'
            }
            $signature = Get-AuthenticodeSignature -LiteralPath $setup
            if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
                $signature.SignerCertificate.Thumbprint -ne $signer) {
                throw 'Lair installer signature is invalid or the signing certificate has changed. Setup was not started.'
            }

            if (-not (Test-LairFreshInstall)) { return }
            Write-Host "Installing Lair $version..."
            $process = Start-Process -FilePath $setup -WorkingDirectory $temp.FullName -ArgumentList '/S' -Wait -PassThru
            if ($process.ExitCode -ne 0) {
                throw "Lair setup failed with exit code $($process.ExitCode)."
            }
        } finally {
            $file.Dispose()
        }

        $installed = Get-ItemProperty -LiteralPath $registration
        if ($installed.InstallLocation -ne $root -or $installed.DisplayVersion -cne $version -or
            -not (Test-Path -LiteralPath "$root\app\Lair.exe" -PathType Leaf) -or
            -not (Test-Path -LiteralPath "$root\Uninstall.exe" -PathType Leaf)) {
            throw 'Lair setup finished but the expected installation could not be confirmed.'
        }
        $info = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText("$root\app\resources\app\build.json"))
        if ($info.build -cne $build) {
            throw 'The installed Lair build does not match the requested release.'
        }
        Write-Host "Installed Lair $version. Open Lair from the Start menu. Lair handles future updates."
    } finally {
        Remove-Item -LiteralPath $temp.FullName -Recurse -Force -ErrorAction Continue
    }
}
