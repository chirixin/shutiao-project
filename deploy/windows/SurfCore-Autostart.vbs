Option Explicit

Dim shell, trayScript, cmd
Set shell = CreateObject("WScript.Shell")
trayScript = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\SurfCore\autostart\surfcore-tray.ps1")
' Windows Forms NotifyIcon needs an STA message pump; keep the console hidden.
cmd = "powershell.exe -NoProfile -NonInteractive -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & trayScript & """"
shell.Run cmd, 0, False
