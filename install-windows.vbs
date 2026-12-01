Option Explicit

Dim shell, fso, target, startMenu, desktop, link, exe, legacyFolder, legacyShortcut
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

target = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\Junie Desktop User")
exe = fso.BuildPath(target, "Junie Desktop.exe")
If Not fso.FileExists(exe) Or Not fso.FileExists(fso.BuildPath(target, "resources\app.asar")) Then
  WScript.Echo "Junie Desktop files are incomplete at " & target
  WScript.Quit 1
End If

startMenu = shell.ExpandEnvironmentStrings("%APPDATA%\Microsoft\Windows\Start Menu\Programs")
desktop = shell.SpecialFolders("Desktop")
If Not fso.FolderExists(startMenu) Then fso.CreateFolder(startMenu)

' Remove the shortcut layout used by older installers so only the current app
' entry remains in the Start Menu.
legacyFolder = fso.BuildPath(startMenu, "Junie Desktop")
legacyShortcut = fso.BuildPath(legacyFolder, "Junie Desktop.lnk")
If fso.FileExists(legacyShortcut) Then fso.DeleteFile legacyShortcut, True
If fso.FolderExists(legacyFolder) Then
  If fso.GetFolder(legacyFolder).Files.Count = 0 And fso.GetFolder(legacyFolder).SubFolders.Count = 0 Then
    fso.DeleteFolder legacyFolder, True
  End If
End If

Set link = shell.CreateShortcut(fso.BuildPath(startMenu, "Junie Desktop.lnk"))
link.TargetPath = exe
link.WorkingDirectory = target
link.IconLocation = exe & ",0"
link.Save

Set link = shell.CreateShortcut(fso.BuildPath(desktop, "Junie Desktop.lnk"))
link.TargetPath = exe
link.WorkingDirectory = target
link.IconLocation = exe & ",0"
link.Save

WScript.Echo "Installed Junie Desktop for this user at " & target
