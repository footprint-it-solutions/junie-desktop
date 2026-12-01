# Junie Desktop 0.2.0 per-user installer bootstrap.
# Set JUNIE_DESKTOP_RELEASE_BASE to the v0.2.0 release download directory before running.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    $version = '0.2.0'
    $archiveName = 'Junie-Desktop-0.2.0-win-x64.zip'
    $expectedSha256 = 'cb25c4c56d823fe094fbf417eef404fb853f42744e11642433b6419f1687b9d4'
    $stageRoot = $null
    $installComplete = $false

    try {
        $releaseBase = $env:JUNIE_DESKTOP_RELEASE_BASE
        if (-not $releaseBase) {
            throw 'Set JUNIE_DESKTOP_RELEASE_BASE to the v0.2.0 release download directory, then run this bootstrap again.'
        }
        $releaseBase = $releaseBase.TrimEnd('/')

        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'This is running elevated. Run it normally as the Windows user who should receive Junie Desktop.'
        }

        if (-not $env:LOCALAPPDATA) {
            throw 'LOCALAPPDATA is unavailable. Run this from a normal signed-in Windows account.'
        }

        $target = Join-Path $env:LOCALAPPDATA 'Programs\Junie Desktop User'
        $runningApp = Get-Process -Name 'Junie Desktop' -ErrorAction SilentlyContinue
        if ($runningApp) {
            throw 'Junie Desktop is already running. Close it, then run this bootstrap again.'
        }

        Write-Host "This will install Junie Desktop $version for $env:USERNAME at:"
        Write-Host "  $target"
        Write-Host 'No Administrator access will be used.'
        $answer = Read-Host 'Continue? (Y/N)'
        if ($answer -notmatch '^(y|yes)$') {
            Write-Host 'Installation cancelled.'
            return
        }

        $stageRoot = Join-Path $env:TEMP ("JunieDesktop-Install-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $stageRoot | Out-Null
        $archivePath = Join-Path $stageRoot $archiveName

        Write-Host 'Downloading the release ZIP...'
        if ($env:JUNIE_DESKTOP_GITHUB_REPOSITORY) {
            if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
                throw 'The private GitHub install needs GitHub CLI (gh) installed and authenticated for this repository.'
            }
            & gh release download "v$version" --repo $env:JUNIE_DESKTOP_GITHUB_REPOSITORY --pattern $archiveName --dir $stageRoot
            if ($LASTEXITCODE -ne 0) {
                throw "GitHub CLI could not download release v$version from $env:JUNIE_DESKTOP_GITHUB_REPOSITORY. Check that gh is authenticated and can access the repository."
            }
        }
        else {
            Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$archiveName" -OutFile $archivePath -TimeoutSec 600
        }

        $actualSha256 = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha256 -ne $expectedSha256) {
            throw "Release ZIP checksum mismatch. Expected $expectedSha256; received $actualSha256."
        }
        Write-Host 'SHA-256 verified.'

        $packageDirectory = Join-Path $stageRoot 'package'
        Expand-Archive -LiteralPath $archivePath -DestinationPath $packageDirectory
        $installerPath = Join-Path $packageDirectory 'install-windows.cmd'
        $appPath = Join-Path $packageDirectory 'win-unpacked\Junie Desktop.exe'
        if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
            throw 'The release ZIP does not contain install-windows.cmd.'
        }
        if (-not (Test-Path -LiteralPath $appPath -PathType Leaf)) {
            throw 'The release ZIP does not contain the expected Windows application files.'
        }

        Write-Host 'Installing for the current Windows user...'
        $targetExe = Join-Path $target 'Junie Desktop.exe'
        $hadNoLaunchOverride = Test-Path -LiteralPath 'Env:\JUNIE_DESKTOP_NO_LAUNCH'
        $previousNoLaunchOverride = $env:JUNIE_DESKTOP_NO_LAUNCH
        $env:JUNIE_DESKTOP_NO_LAUNCH = '1'
        Push-Location $packageDirectory
        try {
            & '.\install-windows.cmd'
            $installerExitCode = $LASTEXITCODE
        }
        finally {
            Pop-Location
            if ($hadNoLaunchOverride) {
                $env:JUNIE_DESKTOP_NO_LAUNCH = $previousNoLaunchOverride
            }
            else {
                Remove-Item -LiteralPath 'Env:\JUNIE_DESKTOP_NO_LAUNCH' -ErrorAction SilentlyContinue
            }
        }

        if ($installerExitCode -ne 0) {
            throw "The per-user installer exited with code $installerExitCode."
        }

        $installComplete = $true
        Write-Host 'Installation completed. Junie Desktop should now be available from the Start Menu and Desktop.'
    }
    catch {
        Write-Host "Installation failed: $($_.Exception.Message)" -ForegroundColor Red
    }
    finally {
        if ($stageRoot -and (Test-Path -LiteralPath $stageRoot)) {
            if ($installComplete) {
                $stageRemoved = $false
                for ($attempt = 1; $attempt -le 5 -and -not $stageRemoved; $attempt++) {
                    try {
                        Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction Stop
                        $stageRemoved = -not (Test-Path -LiteralPath $stageRoot)
                    }
                    catch {
                        if ($attempt -lt 5) {
                            Start-Sleep -Seconds 2
                        }
                    }
                }
                if (-not $stageRemoved) {
                    Write-Warning "Installation succeeded, but Windows kept the staging files in use. They remain at: $stageRoot"
                }
            }
            else {
                Write-Host "Download and extracted files were kept for troubleshooting at: $stageRoot"
            }
        }
    }

    if ($installComplete) {
        try {
            Start-Process -FilePath $targetExe -WorkingDirectory $target
        }
        catch {
            Write-Warning "Installation succeeded, but Junie Desktop could not be launched: $($_.Exception.Message)"
        }
    }
}
