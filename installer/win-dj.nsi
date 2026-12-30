; Win DJ installer. Per user, no administrator rights. Built by build.mjs.
Unicode true
SetCompressor /SOLID lzma
SetCompressorDictSize 64
!include MUI2.nsh
!include x64.nsh
!include WinVer.nsh
!define NAME "Win DJ"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WinDJ"
Name "${NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\Win DJ"
RequestExecutionLevel user
ManifestDPIAware true
BrandingText "${NAME} ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" ""

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_WELCOMEPAGE_TITLE "Install ${NAME} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "This installs ${NAME} for your Windows user and adds it to the desktop and Start menu.$\r$\n$\r$\nThe first time you split a song into stems, ${NAME} downloads a 166 MB model. Everything else works offline.$\r$\n$\r$\nChoose Install to start."
!define MUI_FINISHPAGE_RUN "$INSTDIR\Win DJ.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; An open app keeps its program file locked, so a failed open for writing means it is running.
!macro CLOSED un
Function ${un}WaitUntilClosed
  retry:
  IfFileExists "$INSTDIR\Win DJ.exe" 0 done
  ClearErrors
  FileOpen $0 "$INSTDIR\Win DJ.exe" a
  IfErrors open
  FileClose $0
  Goto done
  open:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${NAME} is open. Close it, then choose Retry." /SD IDCANCEL IDRETRY retry
  SetErrorLevel 3
  Quit
  done:
FunctionEnd
!macroend
!insertmacro CLOSED ""
!insertmacro CLOSED "un."

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "${NAME} needs 64-bit Windows 10 or 11." /SD IDOK
    SetErrorLevel 4
    Quit
  ${EndIf}
  Call WaitUntilClosed
FunctionEnd
Function un.onInit
  Call un.WaitUntilClosed
FunctionEnd

Section
  ; Old app code goes first, so nothing from an earlier version is left behind.
  RMDir /r "$INSTDIR\resources\app"
  SetOutPath "$INSTDIR"
  File /r "${FILES}/*"
  WriteUninstaller "$INSTDIR\Uninstall Win DJ.exe"
  CreateShortcut "$SMPROGRAMS\Win DJ.lnk" "$INSTDIR\Win DJ.exe"
  CreateShortcut "$DESKTOP\Win DJ.lnk" "$INSTDIR\Win DJ.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "${NAME}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Win DJ.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall Win DJ.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall Win DJ.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetOutPath "$TEMP"
  !include "${REMOVE}"
  Delete "$INSTDIR\Uninstall Win DJ.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Win DJ.lnk"
  Delete "$DESKTOP\Win DJ.lnk"
  DeleteRegKey HKCU "${KEY}"
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your Win DJ library, saved points and stems?$\r$\n$\r$\nYour songs and recordings are not touched either way." /SD IDNO IDNO keep
  RMDir /r "$APPDATA\Win DJ"
  keep:
SectionEnd
