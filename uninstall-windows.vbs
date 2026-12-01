Option Explicit

Dim shell, fso, programs, startMenu, desktop, folder, name, links, link
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
programs = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs")
startMenu = shell.ExpandEnvironmentStrings("%APPDATA%\Microsoft\Windows\Start Menu\Programs")
desktop = shell.SpecialFolders("Desktop")

If fso.FolderExists(programs) Then
  For Each folder In fso.GetFolder(programs).SubFolders
    name = LCase(folder.Name)
    If name = "junie desktop user" Or Left(name, 19) = "junie desktop user " Then
      ClearReadOnly folder.Path
      On Error Resume Next
      fso.DeleteFolder folder.Path, True
      Err.Clear
      On Error GoTo 0
    End If
  Next
End If

links = Array(fso.BuildPath(startMenu, "Junie Desktop.lnk"), fso.BuildPath(desktop, "Junie Desktop.lnk"))
For Each link In links
  If fso.FileExists(link) Then fso.DeleteFile link, True
Next

WScript.Echo "Removed Junie Desktop for this user. Session history and preferences were kept."

Sub ClearReadOnly(path)
  Dim folder, file, child
  Set folder = fso.GetFolder(path)
  For Each file In folder.Files
    If (file.Attributes And 1) <> 0 Then file.Attributes = file.Attributes - 1
  Next
  For Each child In folder.SubFolders
    ClearReadOnly child.Path
  Next
  If (folder.Attributes And 1) <> 0 Then folder.Attributes = folder.Attributes - 1
End Sub
