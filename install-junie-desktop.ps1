# Junie Desktop per-user installer bootstrap.
# For GitLab, set JUNIE_DESKTOP_GITLAB_HOST, JUNIE_DESKTOP_GITLAB_PROJECT_ID,
# and JUNIE_DESKTOP_GITLAB_PROJECT. JUNIE_DESKTOP_VERSION defaults to latest.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    $version = '0.2.1'
    $releaseTag = 'v0.2.1'
    $archiveName = "Junie-Desktop-$version-win-x64.zip"
    $expectedSha256 = $null
    $stageRoot = $null
    $installComplete = $false
    $isGitLabInstall = -not [string]::IsNullOrWhiteSpace($env:JUNIE_DESKTOP_GITLAB_PROJECT_ID)

    try {
        if ($isGitLabInstall) {
            $gitlabHost = $env:JUNIE_DESKTOP_GITLAB_HOST
            $gitlabProjectId = $env:JUNIE_DESKTOP_GITLAB_PROJECT_ID
            $gitlabProject = $env:JUNIE_DESKTOP_GITLAB_PROJECT
            if (-not $gitlabHost -or -not $gitlabProject) {
                throw 'Set JUNIE_DESKTOP_GITLAB_HOST and JUNIE_DESKTOP_GITLAB_PROJECT for the GitLab install.'
            }
            if (-not (Get-Command glab -ErrorAction SilentlyContinue)) {
                throw 'The GitLab install requires GitLab CLI (glab) installed and authenticated for this host.'
            }

            $authOutput = & glab auth status --hostname $gitlabHost 2>&1
            if ($LASTEXITCODE -ne 0) {
                throw "GitLab CLI is not authenticated for $gitlabHost. Run glab auth login, then retry."
            }

            $requestedVersion = $env:JUNIE_DESKTOP_VERSION
            if ([string]::IsNullOrWhiteSpace($requestedVersion) -or $requestedVersion -match '^(?i:latest)$') {
                $latestTagOutput = & glab api --hostname $gitlabHost --jq '.tag_name' "projects/$gitlabProjectId/releases/permalink/latest"
                if ($LASTEXITCODE -ne 0) {
                    throw 'Could not resolve the latest GitLab release. Check GitLab access and that the project has a release.'
                }
                $releaseTag = ($latestTagOutput -join '').Trim().Trim('"')
            }
            else {
                $releaseTag = $requestedVersion.Trim()
                if ($releaseTag -notmatch '^v') {
                    $releaseTag = "v$releaseTag"
                }
                $releaseApiPath = "projects/$gitlabProjectId/releases/$([Uri]::EscapeDataString($releaseTag))"
                $releaseTagOutput = & glab api --hostname $gitlabHost --jq '.tag_name' $releaseApiPath
                if ($LASTEXITCODE -ne 0) {
                    throw "GitLab release $releaseTag was not found or is not accessible."
                }
                $releaseTag = ($releaseTagOutput -join '').Trim().Trim('"')
            }

            if ($releaseTag -notmatch '^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') {
                throw "GitLab returned an unsupported release tag: $releaseTag"
            }
            $version = $releaseTag.Substring(1)
            $archiveName = "Junie-Desktop-$version-win-x64.zip"
        }

        $releaseBase = $env:JUNIE_DESKTOP_RELEASE_BASE
        if (-not $isGitLabInstall -and -not $env:JUNIE_DESKTOP_GITHUB_REPOSITORY -and -not $releaseBase) {
            throw 'Set JUNIE_DESKTOP_RELEASE_BASE to the v0.2.1 release download directory, then run this bootstrap again.'
        }
        if ($releaseBase) {
            $releaseBase = $releaseBase.TrimEnd('/')
        }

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
        $checksumName = "$archiveName.sha256"
        $checksumPath = Join-Path $stageRoot $checksumName

        Write-Host 'Downloading the release ZIP...'
        if ($isGitLabInstall) {
            & glab packages download --repo $gitlabProject --name 'junie-desktop' --version $releaseTag --filename $archiveName --path $archivePath
            if ($LASTEXITCODE -ne 0) {
                throw "GitLab CLI could not download $archiveName for release $releaseTag. Check that the Generic Package exists and your account can read it."
            }
            & glab packages download --repo $gitlabProject --name 'junie-desktop' --version $releaseTag --filename $checksumName --path $checksumPath
            if ($LASTEXITCODE -ne 0) {
                throw "GitLab CLI could not download $checksumName for release $releaseTag."
            }
        }
        elseif ($env:JUNIE_DESKTOP_GITHUB_REPOSITORY) {
            if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
                throw 'The private GitHub install needs GitHub CLI (gh) installed and authenticated for this repository.'
            }
            & gh release download $releaseTag --repo $env:JUNIE_DESKTOP_GITHUB_REPOSITORY --pattern $archiveName --dir $stageRoot
            if ($LASTEXITCODE -ne 0) {
                throw "GitHub CLI could not download release $releaseTag from $env:JUNIE_DESKTOP_GITHUB_REPOSITORY. Check that gh is authenticated and can access the repository."
            }
            & gh release download $releaseTag --repo $env:JUNIE_DESKTOP_GITHUB_REPOSITORY --pattern $checksumName --dir $stageRoot
            if ($LASTEXITCODE -ne 0) {
                throw "GitHub CLI could not download $checksumName for release $releaseTag."
            }
        }
        else {
            Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$archiveName" -OutFile $archivePath -TimeoutSec 600
            Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$checksumName" -OutFile $checksumPath -TimeoutSec 60
        }

        $checksumText = Get-Content -LiteralPath $checksumPath -Raw
        $checksumMatch = [regex]::Match($checksumText, '(?im)^\s*([0-9a-f]{64})\b')
        if (-not $checksumMatch.Success) {
            throw "The release checksum file $checksumName does not contain a SHA-256 digest."
        }
        $expectedSha256 = $checksumMatch.Groups[1].Value.ToLowerInvariant()

        $actualSha256 = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha256 -ne $expectedSha256) {
            throw "Release ZIP checksum mismatch for $releaseTag. Expected $expectedSha256; received $actualSha256."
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
