Unicode true
!include MUI2.nsh
!include Sections.nsh
!include FileFunc.nsh
!include x64.nsh
!include WinVer.nsh
!ifdef WIN7
!define APP_TITLE "闪控 Win7"
InstallDir "$LOCALAPPDATA\Programs\FlashRemoteWin7"
!define MUI_WELCOMEPAGE_TEXT "此版本适用于 Windows 7 SP1，需要 .NET Framework 4.8。$\r$\n$\r$\n兼容版使用旧版运行时，不提供虚拟显示、隐私屏保和远程终端。请仅连接信任的设备。Windows 10 和 11 建议安装常规版。"
!else
!define APP_TITLE "闪控"
InstallDir "$LOCALAPPDATA\Programs\FlashRemote"
!endif
Name "${APP_TITLE}"
OutFile "${OUTPUT}"
RequestExecutionLevel user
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
VIAddVersionKey /LANG=2052 "ProductName" "${APP_TITLE}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP_TITLE}安装程序"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright (c) 2026 炽阳001"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"

Function .onInit
!ifdef WIN7
${IfNot} ${AtLeastWin7}
  Goto unsupported
${EndIf}
${If} ${IsWin7}
${AndIfNot} ${AtLeastServicePack} 1
  Goto unsupported
${EndIf}
!if "${ARCH}" == "x64"
${IfNot} ${IsNativeAMD64}
  MessageBox MB_OK|MB_ICONSTOP "此安装包适用于 64 位 Windows。32 位系统请使用 Win7 x86 安装程序。" /SD IDOK
  SetErrorLevel 1633
  Quit
${EndIf}
!endif
ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full" "Release"
${If} $0 < 528040
  MessageBox MB_OK|MB_ICONSTOP "需要 Microsoft .NET Framework 4.8。请先安装该组件并重启电脑，再运行闪控安装程序。" /SD IDOK
  SetErrorLevel 1603
  Quit
${EndIf}
Goto check_options
unsupported:
  MessageBox MB_OK|MB_ICONSTOP "请先安装 Windows 7 Service Pack 1。" /SD IDOK
  SetErrorLevel 1633
  Quit
check_options:
${GetParameters} $0
!else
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
!endif
${GetOptions} $0 "/NO_SHORTCUTS" $1
${IfNot} ${Errors}
  StrCpy $SkipShortcuts 1
${EndIf}
FunctionEnd

!ifndef WIN7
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
!endif

Section "-应用程序"
SetOutPath "$INSTDIR"
File /r "${SOURCE}\*"
File /oname=FlashRemote.ico "..\Logo\FlashRemote.ico"
SectionEnd

Section "创建桌面快捷方式"
${If} $SkipShortcuts != 1
  CreateShortCut "$DESKTOP\${APP_TITLE}.lnk" "$INSTDIR\FlashRemote.exe" "" "$INSTDIR\FlashRemote.ico" 0
${EndIf}
SectionEnd

Section "添加到开始菜单"
${If} $SkipShortcuts != 1
  CreateShortCut "$SMPROGRAMS\${APP_TITLE}.lnk" "$INSTDIR\FlashRemote.exe" "" "$INSTDIR\FlashRemote.ico" 0
${EndIf}
SectionEnd
