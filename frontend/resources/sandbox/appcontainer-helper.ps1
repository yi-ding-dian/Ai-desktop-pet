# AI Desktop Pet — Windows AppContainer 沙箱 helper（2026-12-25）
#
# 用法（由主进程 electron/agent/sandbox/win32.ts 调用）：
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File appcontainer-helper.ps1 -Probe
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File appcontainer-helper.ps1 -Config <json>
#
# -Probe：创建/派生 AppContainer profile、对临时目录授权、以 AppContainer 启动 cmd 验证可用。
# -Config：读 JSON（WindowsSandboxConfig：command/cwd/network/profileName/readWriteDirs/readOnlyDirs），
#          用 icacls 给 AppContainer SID 授权目录，再以 AppContainer 令牌启动 cmd /d /s /c 命令。
#          子进程 stdout/stderr（继承句柄）原样透传给主进程；退出码与子进程一致。
param(
  [switch]$Probe,
  [string]$Config = ''
)

$ErrorActionPreference = 'Stop'

$nativeSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace PetSandbox {
  public static class Native {
    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_CAPABILITIES {
      public IntPtr AppContainerSid;
      public IntPtr Capabilities;
      public uint CapabilityCount;
      public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFOW {
      public int cb;
      public IntPtr lpReserved;
      public IntPtr lpDesktop;
      public IntPtr lpTitle;
      public int dwX;
      public int dwY;
      public int dwXSize;
      public int dwYSize;
      public int dwXCountChars;
      public int dwYCountChars;
      public int dwFillAttribute;
      public int dwFlags;
      public short wShowWindow;
      public short cbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput;
      public IntPtr hStdOutput;
      public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFOEXW {
      public STARTUPINFOW StartupInfo;
      public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern int CreateAppContainerProfile(
      string pszAppContainerName,
      string pszDisplayName,
      string pszDescription,
      IntPtr pCapabilities,
      uint dwCapabilityCount,
      out IntPtr ppSidAppContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern int DeriveAppContainerSidFromAppContainerName(
      string pszAppContainerName,
      out IntPtr ppsidAppContainerSid);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ConvertSidToStringSidW(IntPtr pSid, out IntPtr pStringSid);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ConvertStringSidToSidW(string stringSid, out IntPtr pSid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool InitializeProcThreadAttributeList(
      IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool UpdateProcThreadAttribute(
      IntPtr lpAttributeList, uint dwFlags, IntPtr attribute,
      IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll")]
    public static extern bool DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
      string lpApplicationName, StringBuilder lpCommandLine,
      IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
      bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment,
      string lpCurrentDirectory, ref STARTUPINFOEXW lpStartupInfo,
      out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr LocalFree(IntPtr hMem);
  }

  public static class Runner {
    private const int ProcThreadAttributeSecurityCapabilities = 0x00020009;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint WaitInfinite = 0xFFFFFFFF;

    public static int Launch(string appContainerName, string command, string cwd, bool network) {
      IntPtr sid;
      int hr = CreateOrDeriveSid(appContainerName, out sid);
      if (hr != 0) throw new Win32Exception(hr, "AppContainer profile 创建失败");

      IntPtr capSid = IntPtr.Zero;
      IntPtr capsArray = IntPtr.Zero;
      IntPtr capsStruct = IntPtr.Zero;
      IntPtr attrList = IntPtr.Zero;
      Native.PROCESS_INFORMATION pi = new Native.PROCESS_INFORMATION();
      try {
        uint capabilityCount = 0;
        if (network) {
          // S-1-15-3-1 = internetClient（授予后可出网；不授则断网）
          if (!Native.ConvertStringSidToSidW("S-1-15-3-1", out capSid))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "无法构造网络能力 SID");
          capsArray = Marshal.AllocHGlobal(IntPtr.Size);
          Marshal.WriteIntPtr(capsArray, capSid);
          capabilityCount = 1;
        }
        Native.SECURITY_CAPABILITIES sc = new Native.SECURITY_CAPABILITIES();
        sc.AppContainerSid = sid;
        sc.Capabilities = capsArray;
        sc.CapabilityCount = capabilityCount;
        sc.Reserved = 0;
        capsStruct = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES)));
        Marshal.StructureToPtr(sc, capsStruct, false);

        IntPtr attrSize = IntPtr.Zero;
        Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
        attrList = Marshal.AllocHGlobal(attrSize);
        if (!Native.InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "初始化进程属性列表失败");
        if (!Native.UpdateProcThreadAttribute(
              attrList, 0, new IntPtr(ProcThreadAttributeSecurityCapabilities), capsStruct,
              new IntPtr(Marshal.SizeOf(typeof(Native.SECURITY_CAPABILITIES))),
              IntPtr.Zero, IntPtr.Zero))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "设置 AppContainer 能力失败");

        Native.STARTUPINFOEXW si = new Native.STARTUPINFOEXW();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(Native.STARTUPINFOEXW));
        si.lpAttributeList = attrList;

        string comspec = Environment.GetEnvironmentVariable("ComSpec");
        if (string.IsNullOrEmpty(comspec)) {
          comspec = Environment.SystemDirectory + "\\cmd.exe";
        }
        StringBuilder cmdLine = new StringBuilder();
        cmdLine.Append("\"");
        cmdLine.Append(comspec);
        cmdLine.Append("\" /d /s /c \"");
        cmdLine.Append(command);
        cmdLine.Append("\"");

        bool ok = Native.CreateProcessW(
          null, cmdLine, IntPtr.Zero, IntPtr.Zero, true,
          CreateNoWindow | ExtendedStartupInfoPresent, IntPtr.Zero,
          string.IsNullOrEmpty(cwd) ? Environment.CurrentDirectory : cwd,
          ref si, out pi);
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), "在 AppContainer 中启动命令失败");

        uint wait = Native.WaitForSingleObject(pi.hProcess, WaitInfinite);
        if (wait != 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "等待沙箱进程失败");
        uint exitCode = 0;
        Native.GetExitCodeProcess(pi.hProcess, out exitCode);
        return unchecked((int)exitCode);
      } finally {
        if (pi.hProcess != IntPtr.Zero) Native.CloseHandle(pi.hProcess);
        if (pi.hThread != IntPtr.Zero) Native.CloseHandle(pi.hThread);
        if (attrList != IntPtr.Zero) {
          Native.DeleteProcThreadAttributeList(attrList);
          Marshal.FreeHGlobal(attrList);
        }
        if (capsStruct != IntPtr.Zero) Marshal.FreeHGlobal(capsStruct);
        if (capsArray != IntPtr.Zero) Marshal.FreeHGlobal(capsArray);
        if (capSid != IntPtr.Zero) Native.LocalFree(capSid);
        if (sid != IntPtr.Zero) Native.LocalFree(sid);
      }
    }

    private static int CreateOrDeriveSid(string name, out IntPtr sid) {
      int hr = Native.CreateAppContainerProfile(
        name, name, "AI Desktop Pet agent bash sandbox", IntPtr.Zero, 0, out sid);
      if (hr == 0) return 0;
      // 已存在（ERROR_ALREADY_EXISTS 等）：按名字派生 SID
      return Native.DeriveAppContainerSidFromAppContainerName(name, out sid);
    }
  }
}
'@

if (-not ([System.Management.Automation.PSTypeName]'PetSandbox.Runner').Type) {
  Add-Type -TypeDefinition $nativeSource -Language CSharp
}

function Get-SandboxSid([string]$name) {
  $sidPtr = [IntPtr]::Zero
  $hr = [PetSandbox.Native]::CreateAppContainerProfile(
    $name, $name, 'AI Desktop Pet agent bash sandbox', [IntPtr]::Zero, 0, [ref]$sidPtr)
  if ($hr -ne 0) {
    $hr = [PetSandbox.Native]::DeriveAppContainerSidFromAppContainerName($name, [ref]$sidPtr)
    if ($hr -ne 0) {
      throw ("AppContainer profile 不可用（HRESULT=0x{0:X8}）" -f $hr)
    }
  }
  $strPtr = [IntPtr]::Zero
  if (-not [PetSandbox.Native]::ConvertSidToStringSidW($sidPtr, [ref]$strPtr)) {
    throw 'AppContainer SID 转换失败'
  }
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringUni($strPtr)
  } finally {
    if ($strPtr -ne [IntPtr]::Zero) { [PetSandbox.Native]::LocalFree($strPtr) | Out-Null }
    if ($sidPtr -ne [IntPtr]::Zero) { [PetSandbox.Native]::LocalFree($sidPtr) | Out-Null }
  }
}

function Grant-SandboxDir([string]$path, [string]$sid, [string]$perm, [bool]$recursive) {
  if ([string]::IsNullOrEmpty($path)) { return }
  if (-not (Test-Path -LiteralPath $path)) { return }
  # 注意：$args 是 PowerShell 自动变量，这里用独立变量名
  $icaclsArgs = @($path, '/grant', ("*{0}:(OI)(CI){1}" -f $sid, $perm), '/Q', '/C')
  if ($recursive) { $icaclsArgs += '/T' }
  & icacls.exe @icaclsArgs | Out-Null
}

$defaultProfile = 'AiDesktopPetAgentSandbox'

try {
  if ($Probe) {
    $sid = Get-SandboxSid $defaultProfile
    $probeDir = Join-Path $env:TEMP ('pet-sandbox-probe-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $probeDir -Force | Out-Null
    try {
      Grant-SandboxDir $probeDir $sid 'M' $false
      $code = [PetSandbox.Runner]::Launch($defaultProfile, 'echo appcontainer-ok', $probeDir, $false)
      if ($code -ne 0) { throw "AppContainer 探测命令退出码 $code" }
    } finally {
      Remove-Item -LiteralPath $probeDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    exit 0
  }

  if ([string]::IsNullOrEmpty($Config)) { throw '缺少 -Config 参数' }
  $cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
  $profileName = [string]$cfg.profileName
  if ([string]::IsNullOrEmpty($profileName)) { $profileName = $defaultProfile }
  $sid = Get-SandboxSid $profileName

  foreach ($entry in @($cfg.readWriteDirs)) {
    Grant-SandboxDir ([string]$entry.path) $sid 'M' ([bool]$entry.recursive)
  }
  foreach ($entry in @($cfg.readOnlyDirs)) {
    Grant-SandboxDir ([string]$entry.path) $sid 'RX' ([bool]$entry.recursive)
  }

  $code = [PetSandbox.Runner]::Launch(
    $profileName,
    [string]$cfg.command,
    [string]$cfg.cwd,
    [bool]$cfg.network)
  exit $code
} catch {
  [Console]::Error.WriteLine('[sandbox-win] ' + $_.Exception.Message)
  exit 1
}
