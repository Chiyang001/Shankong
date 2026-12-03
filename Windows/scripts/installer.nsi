Unicode true
!include MUI2.nsh
!include Sections.nsh
!include FileFunc.nsh
!include x64.nsh
!include WinVer.nsh
Name "闪控"
OutFile "${OUTPUT}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\FlashRemote"
!define MUI_ICON "..\Logo\FlashRemote.ico"
SetCompressor zlib
Var SkipShortcuts
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_COMPONENTSPAGE_NODESC
!define MUI_PAGE_HEADER_TEXT "快捷方式"
!define MUI_PAGE_HEADER_SUBTEXT "选择在哪里创建闪控快捷方式。"
!define MUI_COMPONENTSPAGE_TEXT_TOP "勾选需要的位置，然后点击“安装”。"
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_REBOOTLATER_DEFAULT
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

VIProductVersion "${NUMERIC_VERSION}"
VIFileVersion "${NUMERIC_VERSION}"
VIAddVersionKey /LANG=2052 "ProductName" "闪控"
VIAddVersionKey /LANG=2052 "FileDescription" "闪控安装程序"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"

Function .onInit
${IfNot} ${IsNativeAMD64}
${OrIfNot} ${AtLeastWin10}
  MessageBox MB_OK|MB_ICONSTOP "此安装包适用于 x64 版 Windows 10 和 Windows 11。ARM64 设备请使用对应的便携版。" /SD IDOK
  SetErrorLevel 1633
  Quit
${EndIf}

${GetParameters} $0
${GetOptions} $0 "/DRIVERONLY" $1
${IfNot} ${Errors}
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${SOURCE}\resources\FlashDisplay.exe"
  SetOutPath "$PLUGINSDIR\usbmmidd_v2"
  File /r "${SOURCE}\resources\usbmmidd_v2\*"
  nsExec::Exec '"$PLUGINSDIR\FlashDisplay.exe" --install-driver'
  Pop $0
  ${If} $0 == "error"
    StrCpy $0 10
  ${EndIf}
  SetOutPath "$TEMP"
  SetErrorLevel $0
  Quit
${EndIf}
${GetOptions} $0 "/NO_SHORTCUTS" $1
${IfNot} ${Errors}
  StrCpy $SkipShortcuts 1
${EndIf}
FunctionEnd

Section "-虚拟显示驱动"
InitPluginsDir
SetOutPath "$PLUGINSDIR"
File "${SOURCE}\resources\FlashDisplay.exe"
prepare_driver:
DetailPrint "正在检查超级屏和虚拟屏所需的 Amyuni 虚拟显示驱动…"
nsExec::Exec '"$PLUGINSDIR\FlashDisplay.exe" --prepare-driver "$EXEPATH"'
Pop $0
${If} $0 == 3010
  DetailPrint "虚拟显示驱动需要重启 Windows 才能启用。"
  SetRebootFlag true
  SetErrorLevel 3010
${ElseIf} $0 != 0
  StrCpy $1 "虚拟显示驱动安装失败。请确认系统允许安装 Amyuni 虚拟显示驱动，然后重试。"
  ${If} $0 == 1223
    StrCpy $1 "虚拟显示驱动需要管理员权限。点击“重试”并允许 Windows 的权限请求。"
  ${EndIf}
  DetailPrint "$1"
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$1" /SD IDCANCEL IDRETRY prepare_driver
  ${If} $0 == "error"
    StrCpy $0 10
  ${EndIf}
  SetErrorLevel $0
  Abort
${Else}
  DetailPrint "虚拟显示驱动已就绪。"
${EndIf}
SectionEnd

Section "-应用程序"
SetOutPath "$INSTDIR"
File /r "${SOURCE}\*"
File /oname=FlashRemote.ico "..\Logo\FlashRemote.ico"
SectionEnd

Section "创建桌面快捷方式"
${If} $SkipShortcuts != 1
  CreateShortCut "$DESKTOP\闪控.lnk" "$INSTDIR\FlashRemote.exe" "" "$INSTDIR\FlashRemote.ico" 0
${EndIf}
SectionEnd

Section "添加到开始菜单"
${If} $SkipShortcuts != 1
  CreateShortCut "$SMPROGRAMS\闪控.lnk" "$INSTDIR\FlashRemote.exe" "" "$INSTDIR\FlashRemote.ico" 0
${EndIf}
SectionEnd
