; Inno Setup script for HeiNote Windows Desktop Installer
; Invoked by scripts/build-desktop.mjs with:
;   ISCC /DAppVersion=0.1.85 /DStageDir=... /DOutDir=... /DOutBase=HeiNote-Setup-v0.1.85-win-x64 /DIconFile=... desktop/packaging/heinote.iss

#ifndef AppVersion
  #define AppVersion "0.1.85"
#endif

[Setup]
AppId={{8F6D4F39-7B6D-4D4B-A1E1-5439C7B96E8A}
AppName=小黑笔记 (HeiNote)
AppVerName=小黑笔记 {#AppVersion}
AppVersion={#AppVersion}
AppPublisher=HeiNote
DefaultDirName={autopf}\HeiNote
DefaultGroupName=小黑笔记
AllowNoIcons=yes
PrivilegesRequired=admin
OutputDir={#OutDir}
OutputBaseFilename={#OutBase}
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\heinote.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut (创建桌面快捷方式)"; GroupDescription: "Additional icons:"; Flags: checkedonce

[InstallDelete]
Type: files; Name: "{app}\runtime\node.exe"
Type: dirifempty; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\app\server"
Type: files; Name: "{app}\app\scripts\update-runner.mjs"
Type: files; Name: "{app}\app\package.json"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\小黑笔记 (HeiNote)"; Filename: "{app}\HeiNote.exe"; IconFilename: "{app}\heinote.ico"
Name: "{group}\卸载小黑笔记"; Filename: "{uninstallexe}"
Name: "{autodesktop}\小黑笔记"; Filename: "{app}\HeiNote.exe"; IconFilename: "{app}\heinote.ico"; Tasks: desktopicon

[Registry]
; Register HeiNote in Windows "Open with" for Markdown files without hijacking the user's current default editor.
Root: HKCR; Subkey: "HeiNote.Markdown"; ValueType: string; ValueName: ""; ValueData: "Markdown 文档 (小黑笔记)"; Flags: uninsdeletekey
Root: HKCR; Subkey: "HeiNote.Markdown\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\heinote.ico,0"
Root: HKCR; Subkey: "HeiNote.Markdown\shell\open"; ValueType: string; ValueName: ""; ValueData: "用小黑笔记导入并打开"
Root: HKCR; Subkey: "HeiNote.Markdown\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\HeiNote.exe"" ""%1"""
Root: HKCR; Subkey: ".md\OpenWithProgids"; ValueType: string; ValueName: "HeiNote.Markdown"; ValueData: ""; Flags: uninsdeletevalue
Root: HKCR; Subkey: ".markdown\OpenWithProgids"; ValueType: string; ValueName: "HeiNote.Markdown"; ValueData: ""; Flags: uninsdeletevalue
; Register heinote:// custom URL protocol for local desktop deep links.
Root: HKCR; Subkey: "heinote"; ValueType: string; ValueName: ""; ValueData: "URL:HeiNote Protocol"; Flags: uninsdeletekey
Root: HKCR; Subkey: "heinote"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCR; Subkey: "heinote\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\heinote.ico,0"
Root: HKCR; Subkey: "heinote\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\HeiNote.exe"" ""%1"""
Root: HKCU; Subkey: "Software\Classes\heinote"; ValueType: string; ValueName: ""; ValueData: "URL:HeiNote Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\heinote"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\heinote\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\heinote.ico,0"
Root: HKCU; Subkey: "Software\Classes\heinote\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\HeiNote.exe"" ""%1"""

[Run]
; Remove stale rule before adding the current path so upgrades stay clean.
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""HeiNote Server"""; Flags: runhidden; StatusMsg: "正在配置内网防火墙放行规则..."
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""HeiNote Server"" dir=in action=allow program=""{app}\HeiNote.exe"" enable=yes profile=private,public"; Flags: runhidden; StatusMsg: "正在配置内网防火墙放行规则..."
Filename: "{app}\HeiNote.exe"; Description: "Launch HeiNote now (立即启动小黑笔记)"; Flags: nowait postinstall skipifsilent runasoriginaluser
Filename: "{app}\HeiNote.exe"; Flags: nowait postinstall skipifnotsilent runasoriginaluser

[UninstallRun]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""HeiNote Server"""; Flags: runhidden; RunOnceId: "RemoveHeiNoteFirewall"

[UninstallDelete]
Type: files; Name: "{app}\runtime\*"
