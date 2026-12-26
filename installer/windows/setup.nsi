Unicode true
!ifndef VERSION
!define VERSION "0.1.0"
!endif
Name "mistral"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "mistral"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "FileDescription" "mistral installer"
OutFile "..\..\dist\mistral-windows-x64-setup.exe"
InstallDir "$LOCALAPPDATA\Programs\mistral"
InstallDirRegKey HKCU "Software\mistral" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
!include "MUI2.nsh"
!define MUI_ICON "..\..\internal\branding\assets\app.ico"
!define MUI_UNICON "..\..\internal\branding\assets\app.ico"
!include "FileFunc.nsh"
!define MUI_LANGDLL_REGISTRY_ROOT HKCU
!define MUI_LANGDLL_REGISTRY_KEY "Software\mistral"
!define MUI_LANGDLL_REGISTRY_VALUENAME "InstallerLanguage"
!define MUI_LANGDLL_ALWAYSSHOW
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION Launch
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\..\LICENSE"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_RESERVEFILE_LANGDLL

LangString ConfirmRemoveData ${LANG_SIMPCHINESE} "是否同时删除本地模型、配置与凭据数据目录（$APPDATA\mistral，约 $0 MB）？$\r$\n选择“否”将保留已下载的模型。"
LangString ConfirmRemoveData ${LANG_ENGLISH} "Also delete local models, settings, and credentials in $APPDATA\mistral (~$0 MB)?$\r$\nChoose 'No' to keep downloaded models."

Function .onInit
  !insertmacro MUI_LANGDLL_DISPLAY
FunctionEnd
Function Launch
  StrCpy $0 "en-US"
  StrCmp $LANGUAGE 2052 0 +2
  StrCpy $0 "zh-CN"
  Exec '"$INSTDIR\mistral.exe" --language $0'
FunctionEnd
!define ENV_HWND_BROADCAST 0xffff
!define ENV_WM_SETTINGCHANGE 0x001A
; ReadRegStr silently truncates values at NSIS_MAX_STRLEN; never write back a PATH that may have been truncated.
!define /math PATH_SAFE_MAX ${NSIS_MAX_STRLEN} - 1

Function _TrimTrailingBackslash
  Push $1
  _ttb_loop:
    StrCmp $0 "" _ttb_done
    StrCpy $1 $0 "" -1
    StrCmp $1 "\" 0 _ttb_done
    StrCpy $0 $0 -1
    Goto _ttb_loop
  _ttb_done:
  Pop $1
FunctionEnd

Function AddToUserPath
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $8
  Push $9

  StrCpy $0 "$INSTDIR"
  Call _TrimTrailingBackslash
  StrCpy $9 "$0"
  StrCmp $9 "" _atup_exit

  ReadRegStr $1 HKCU "Environment" "Path"
  StrCmp $1 "" 0 _atup_check
  WriteRegExpandStr HKCU "Environment" "Path" "$9"
  SendMessage ${ENV_HWND_BROADCAST} ${ENV_WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  Goto _atup_exit

  _atup_check:
  StrLen $4 "$1"
  IntCmp $4 ${PATH_SAFE_MAX} _atup_toolong 0 _atup_toolong
  StrLen $5 "$9"
  IntOp $4 $4 + $5
  IntOp $4 $4 + 1
  IntCmp $4 ${PATH_SAFE_MAX} _atup_toolong 0 _atup_toolong
  StrCpy $8 0
  StrCpy $2 "$1"
  _atup_scan_loop:
    StrCmp $2 "" _atup_scan_done
    StrLen $4 "$2"
    StrCpy $3 0
    _atup_find_semi:
      IntCmp $3 $4 _atup_no_semi 0 _atup_no_semi
      StrCpy $5 "$2" 1 $3
      StrCmp $5 ";" _atup_found_semi
      IntOp $3 $3 + 1
      Goto _atup_find_semi
    _atup_found_semi:
      StrCpy $5 "$2" $3
      IntOp $3 $3 + 1
      StrCpy $2 "$2" "" $3
      Goto _atup_handle_seg
    _atup_no_semi:
      StrCpy $5 "$2"
      StrCpy $2 ""
    _atup_handle_seg:
      StrCpy $0 "$5"
      Call _TrimTrailingBackslash
      StrCmp $0 "$9" 0 _atup_scan_loop
      StrCpy $8 1
  _atup_scan_done:
  StrCmp $8 1 _atup_exit

  StrCpy $5 "$1" "" -1
  StrCmp $5 ";" 0 +3
  StrCpy $1 "$1$9"
  Goto +2
  StrCpy $1 "$1;$9"
  WriteRegExpandStr HKCU "Environment" "Path" "$1"
  SendMessage ${ENV_HWND_BROADCAST} ${ENV_WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  Goto _atup_exit
  _atup_toolong:
  DetailPrint "PATH is too long to update safely; add $9 to PATH manually to use mistralctl."
  _atup_exit:
  Pop $9
  Pop $8
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Section "mistral"
  SetShellVarContext current
  IfFileExists "$INSTDIR\mistral.exe" 0 +6
  ExecWait '"$INSTDIR\mistral.exe" --data-dir "$APPDATA\mistral" --quit'
  System::Call 'kernel32::SetEnvironmentVariable(t "MISTRAL_KILL_PATH", t "$INSTDIR\mistral.exe")'
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process -Name mistral -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and ([string]::Equals($$_.Path, $$env:MISTRAL_KILL_PATH, [System.StringComparison]::OrdinalIgnoreCase)) } | Stop-Process -Force"'
  System::Call 'kernel32::SetEnvironmentVariable(t "MISTRAL_KILL_PATH", i 0)'
  Sleep 1000
  ; Replace the program files of a legacy mistral-gui installation; its data directory is kept.
  ReadRegStr $1 HKCU "Software\mistral-gui" "InstallDir"
  StrCmp $1 "" legacyDone
  IfFileExists "$1\uninstall.exe" 0 legacyDone
  ExecWait '"$1\uninstall.exe" /S _?=$1'
  Delete "$1\uninstall.exe"
  Delete "$1\mistral-gui.exe.old.*"
  RMDir "$1"
  legacyDone:
  SetOutPath "$INSTDIR"
  File "..\..\dist\mistral.exe"
  File "..\..\dist\mistralctl.exe"
  Call AddToUserPath
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateDirectory "$SMPROGRAMS\mistral"
  IfFileExists "$SMPROGRAMS\mistral\mistral.lnk" +2 0
  CreateShortcut "$SMPROGRAMS\mistral\mistral.lnk" "$INSTDIR\mistral.exe" "" "$INSTDIR\mistral.exe" 0
  IfFileExists "$SMPROGRAMS\mistral\Uninstall.lnk" +2 0
  CreateShortcut "$SMPROGRAMS\mistral\Uninstall.lnk" "$INSTDIR\uninstall.exe"
  IfFileExists "$DESKTOP\mistral.lnk" +2 0
  CreateShortcut "$DESKTOP\mistral.lnk" "$INSTDIR\mistral.exe" "" "$INSTDIR\mistral.exe" 0
  WriteRegStr HKCU "Software\mistral" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "DisplayName" "mistral"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "DisplayIcon" "$INSTDIR\mistral.exe,0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "UninstallString" '$\"$INSTDIR\uninstall.exe$\"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral" "NoRepair" 1
SectionEnd
Function un.onInit
  !insertmacro MUI_UNGETLANGUAGE
FunctionEnd
Function un._TrimTrailingBackslash
  Push $1
  _un_ttb_loop:
    StrCmp $0 "" _un_ttb_done
    StrCpy $1 $0 "" -1
    StrCmp $1 "\" 0 _un_ttb_done
    StrCpy $0 $0 -1
    Goto _un_ttb_loop
  _un_ttb_done:
  Pop $1
FunctionEnd

Function un.RemoveFromUserPath
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $7
  Push $8
  Push $9

  StrCpy $0 "$INSTDIR"
  Call un._TrimTrailingBackslash
  StrCpy $9 "$0"
  StrCmp $9 "" _rfup_exit

  ReadRegStr $1 HKCU "Environment" "Path"
  StrCmp $1 "" _rfup_exit
  StrLen $4 "$1"
  IntCmp $4 ${PATH_SAFE_MAX} _rfup_toolong 0 _rfup_toolong

  StrCpy $7 ""
  StrCpy $8 0
  StrCpy $2 "$1"
  _rfup_scan_loop:
    StrCmp $2 "" _rfup_scan_done
    StrLen $4 "$2"
    StrCpy $3 0
    _rfup_find_semi:
      IntCmp $3 $4 _rfup_no_semi 0 _rfup_no_semi
      StrCpy $5 "$2" 1 $3
      StrCmp $5 ";" _rfup_found_semi
      IntOp $3 $3 + 1
      Goto _rfup_find_semi
    _rfup_found_semi:
      StrCpy $5 "$2" $3
      IntOp $3 $3 + 1
      StrCpy $2 "$2" "" $3
      Goto _rfup_handle_seg
    _rfup_no_semi:
      StrCpy $5 "$2"
      StrCpy $2 ""
    _rfup_handle_seg:
      StrCpy $0 "$5"
      Call un._TrimTrailingBackslash
      StrCmp $0 "$9" 0 _rfup_keep_seg
      StrCpy $8 1
      Goto _rfup_scan_loop
    _rfup_keep_seg:
      StrCmp $5 "" _rfup_scan_loop
      StrCmp $7 "" 0 +3
      StrCpy $7 "$5"
      Goto _rfup_scan_loop
      StrCpy $7 "$7;$5"
      Goto _rfup_scan_loop
  _rfup_scan_done:
  StrCmp $8 0 _rfup_exit

  StrCmp $7 "" 0 +3
  DeleteRegValue HKCU "Environment" "Path"
  Goto +2
  WriteRegExpandStr HKCU "Environment" "Path" "$7"
  SendMessage ${ENV_HWND_BROADCAST} ${ENV_WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  Goto _rfup_exit
  _rfup_toolong:
  DetailPrint "PATH is too long to update safely; remove $9 from PATH manually."
  _rfup_exit:
  Pop $9
  Pop $8
  Pop $7
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  ; Stop running instance across default or custom port recorded in instance.json, then stop only processes matching this install path
  IfFileExists "$INSTDIR\mistral.exe" 0 +2
  ExecWait '"$INSTDIR\mistral.exe" --data-dir "$APPDATA\mistral" --quit'
  System::Call 'kernel32::SetEnvironmentVariable(t "MISTRAL_KILL_PATH", t "$INSTDIR\mistral.exe")'
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process -Name mistral -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and ([string]::Equals($$_.Path, $$env:MISTRAL_KILL_PATH, [System.StringComparison]::OrdinalIgnoreCase)) } | Stop-Process -Force"'
  System::Call 'kernel32::SetEnvironmentVariable(t "MISTRAL_KILL_PATH", i 0)'
  Sleep 1000
  Delete "$INSTDIR\mistral.exe"
  Delete "$INSTDIR\mistralctl.exe"
  Call un.RemoveFromUserPath
  Delete "$INSTDIR\mistral.exe.previous"
  Delete "$INSTDIR\mistral.exe.next"
  Delete "$INSTDIR\mistralctl.exe.previous"
  Delete "$INSTDIR\mistralctl.exe.next"
  Delete "$INSTDIR\mistral.exe.failed-*"
  RMDir /r "$INSTDIR\.mistral-unpack"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$DESKTOP\mistral.lnk"
  Delete "$SMPROGRAMS\mistral\mistral.lnk"
  Delete "$SMPROGRAMS\mistral\Uninstall.lnk"
  RMDir "$SMPROGRAMS\mistral"
  Delete "$DESKTOP\mistral.lnk"
  Delete "$SMPROGRAMS\mistral\mistral.lnk"
  Delete "$SMPROGRAMS\mistral\Uninstall.lnk"
  RMDir "$SMPROGRAMS\mistral"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "mistral"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mistral"
  DeleteRegKey HKCU "Software\mistral"

  ; Prompt interactive user to optionally remove $APPDATA\mistral with disk usage; silent uninstall (/S) defaults to IDNO (M-S20)
  IfFileExists "$APPDATA\mistral\*.*" 0 doneData
  ${GetSize} "$APPDATA\mistral" "/S=0M" $0 $1 $2
  MessageBox MB_YESNO|MB_ICONQUESTION "$(ConfirmRemoveData)" /SD IDNO IDNO doneData
  RMDir /r "$APPDATA\mistral"
  doneData:
SectionEnd
