Set ws = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
desktop = dir & "\desktop-next"
electron = desktop & "\node_modules\electron\dist\electron.exe"
If fso.FileExists(electron) And fso.FileExists(desktop & "\dist\main.cjs") Then
    ws.CurrentDirectory = desktop
    Set procEnv = ws.Environment("Process")
    procEnv.Remove "ELECTRON_RUN_AS_NODE"
    ws.Run """" & electron & """ .", 1, False
    WScript.Quit
End If
WScript.Echo "PrismGate desktop missing. Run npm ci and npm run build in desktop-next."
WScript.Quit 1
