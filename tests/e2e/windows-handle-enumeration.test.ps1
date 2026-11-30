$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Windows is required for this synthetic test' }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class NativeDirectoryProbe
{
    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatusBlock
    {
        public IntPtr Status;
        public UIntPtr Information;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeString
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributes
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileAttributeTagInformation
    {
        public uint FileAttributes;
        public uint ReparseTag;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
private static extern bool GetVolumeNameForVolumeMountPointW(string mountPoint, StringBuilder volumeName, uint length);
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
private static extern bool MoveFileExW(string existingName, string newName, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool RemoveDirectoryW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectoryW(string path, IntPtr security);

    [DllImport("ntdll.dll")]
    private static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes, ref IoStatusBlock status, IntPtr allocationSize, uint fileAttributes, uint share, uint disposition, uint options, IntPtr eaBuffer, uint eaLength);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationFile(SafeFileHandle handle, ref IoStatusBlock status, out FileAttributeTagInformation information, uint length, int informationClass);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryDirectoryFile(SafeFileHandle handle, IntPtr evt, IntPtr apc, IntPtr apcContext, ref IoStatusBlock status, IntPtr buffer, uint length, int informationClass, [MarshalAs(UnmanagedType.U1)] bool returnSingle, IntPtr fileName, [MarshalAs(UnmanagedType.U1)] bool restartScan);

    private const uint FileListDirectory = 0x0001;
    private const uint FileReadAttributes = 0x0080;
    private const uint FileShareAll = 0x0007;
    private const uint FileShareRead = 0x0001;
    private const uint NtFileOpen = 1;
    private const uint Win32OpenExisting = 3;
    private const uint FileDirectoryFile = 0x00000001;
    private const uint FileSynchronousIoNonAlert = 0x00000020;
    private const uint FileSynchronize = 0x00100000;
    private const uint FileOpenReparsePoint = 0x00200000;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FileFlagOpenReparsePoint = 0x00200000;
    private const uint FileAttributeDirectory = 0x00000010;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private const int FileAttributeTagInformationClass = 35;
    private const int FileNamesInformationClass = 12;
    private const int StatusNoMoreFiles = unchecked((int)0x80000006);
    public sealed class DirectoryWalk : IDisposable
    {
        private readonly List<SafeFileHandle> handles;
        private bool disposed;
        public string[] Identities { get; private set; }
        public SafeFileHandle FinalHandle { get { return handles[handles.Count - 1]; } }

        internal DirectoryWalk(List<SafeFileHandle> ownedHandles, List<string> identities)
        {
            handles = ownedHandles;
            Identities = identities.ToArray();
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            for (int i = handles.Count - 1; i >= 0; i--) handles[i].Dispose();
        }
    }

    public static SafeFileHandle OpenPath(string path)
    {
        SafeFileHandle handle = CreateFileW(path, FileListDirectory | FileReadAttributes, FileShareAll, IntPtr.Zero, Win32OpenExisting, FileFlagBackupSemantics | FileFlagOpenReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            handle.Dispose();
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        try
        {
            VerifyDirectory(handle);
            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }
    public static SafeFileHandle OpenVolumeRoot(string mountPath)
    {
        if (String.IsNullOrWhiteSpace(mountPath) || !mountPath.EndsWith("\\", StringComparison.Ordinal))
            throw new ArgumentException("A volume mount root is required", "mountPath");
        StringBuilder volumeName = new StringBuilder(128);
        if (!GetVolumeNameForVolumeMountPointW(mountPath, volumeName, (uint)volumeName.Capacity))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return OpenPath(volumeName.ToString());
    }

    public static uint VolumeSerial(SafeFileHandle handle)
    {
        ByHandleFileInformation info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return info.VolumeSerialNumber;
    }

    public static DirectoryWalk WalkFromVolumeRoot(SafeFileHandle volumeRoot, string relativePath, uint expectedVolumeSerial, int protectedFromIndex)
    {
        if (String.IsNullOrWhiteSpace(relativePath) || Path.IsPathRooted(relativePath) || relativePath.IndexOf('/') >= 0)
            throw new ArgumentException("A relative path is required", "relativePath");
        string[] components = relativePath.Split('\\');
        if (protectedFromIndex < 0 || protectedFromIndex >= components.Length)
            throw new ArgumentOutOfRangeException("protectedFromIndex");
        foreach (string component in components)
        {
            if (String.IsNullOrWhiteSpace(component) || component == "." || component == ".." ||
                component.IndexOfAny(new[] { '\\', '/', '\0', ':', '*', '?', '"', '<', '>', '|' }) >= 0)
                throw new ArgumentException("Invalid relative path component", "relativePath");
        }

        List<SafeFileHandle> handles = new List<SafeFileHandle>();
        List<string> identities = new List<string>();
        SafeFileHandle parent = volumeRoot;
        try
        {
            for (int i = 0; i < components.Length; i++)
            {
                uint share = i < protectedFromIndex ? FileShareAll : FileShareRead;
                SafeFileHandle child = OpenChild(parent, components[i], share);
                handles.Add(child);
                if (VolumeSerial(child) != expectedVolumeSerial)
                    throw new IOException("A path component changed volume identity");
                identities.Add(Identity(child));
                parent = child;
            }
            return new DirectoryWalk(handles, identities);
        }
        catch
        {
            for (int i = handles.Count - 1; i >= 0; i--) handles[i].Dispose();
            throw;
        }
    }

    public static Task<int> StartMoveAfterSignal(string source, string destination, ManualResetEventSlim startSignal)
    {
        return Task.Run(() =>
        {
            if (!startSignal.Wait(2000)) return -1;
            if (MoveFileExW(source, destination, 0)) return 0;
            return Marshal.GetLastWin32Error();
        });
    }

    public static SafeFileHandle OpenChild(SafeFileHandle parent, string name, uint share)
    {
        if (String.IsNullOrWhiteSpace(name) || name == "." || name == ".." || name.IndexOfAny(new[] { '\\', '/', '\0', ':' }) >= 0)
            throw new ArgumentException("A single child name is required", "name");

        IntPtr nameBuffer = IntPtr.Zero;
        IntPtr unicodeBuffer = IntPtr.Zero;
        bool parentReferenceAdded = false;
        try
        {
            parent.DangerousAddRef(ref parentReferenceAdded);
            nameBuffer = Marshal.StringToHGlobalUni(name);
            UnicodeString unicode = new UnicodeString { Length = checked((ushort)(name.Length * 2)), MaximumLength = checked((ushort)(name.Length * 2)), Buffer = nameBuffer };
            unicodeBuffer = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
            Marshal.StructureToPtr(unicode, unicodeBuffer, false);
            ObjectAttributes attributes = new ObjectAttributes { Length = Marshal.SizeOf<ObjectAttributes>(), RootDirectory = parent.DangerousGetHandle(), ObjectName = unicodeBuffer, Attributes = 0x40 };
            IoStatusBlock status = new IoStatusBlock();
            SafeFileHandle child;
            int result = NtCreateFile(out child, FileListDirectory | FileReadAttributes | FileSynchronize, ref attributes, ref status, IntPtr.Zero, 0, share, NtFileOpen, FileDirectoryFile | FileOpenReparsePoint | FileSynchronousIoNonAlert, IntPtr.Zero, 0);
            if (result < 0)
                throw new IOException("NtCreateFile failed with NTSTATUS 0x" + unchecked((uint)result).ToString("X8"));
            try
            {
                VerifyDirectory(child);
                return child;
            }
            catch
            {
                child.Dispose();
                throw;
            }
        }
        finally
        {
            if (unicodeBuffer != IntPtr.Zero) Marshal.FreeHGlobal(unicodeBuffer);
            if (nameBuffer != IntPtr.Zero) Marshal.FreeHGlobal(nameBuffer);
            if (parentReferenceAdded) parent.DangerousRelease();
    }
        }

    public static SafeFileHandle OpenChild(SafeFileHandle parent, string name)
    {
        return OpenChild(parent, name, FileShareAll);
    }



    public static string Identity(SafeFileHandle handle)
    {
        ByHandleFileInformation info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return info.VolumeSerialNumber.ToString("X8") + ":" + info.FileIndexHigh.ToString("X8") + info.FileIndexLow.ToString("X8");
    }

    public static string[] Enumerate(SafeFileHandle handle)
    {
        List<string> names = new List<string>();
        IntPtr buffer = Marshal.AllocHGlobal(65536);
        try
        {
            bool restart = true;
            while (true)
            {
                IoStatusBlock status = new IoStatusBlock();
                int result = NtQueryDirectoryFile(handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, ref status, buffer, 65536, FileNamesInformationClass, false, IntPtr.Zero, restart);
                restart = false;
                if (result == StatusNoMoreFiles) break;
                if (result < 0) throw new IOException("NtQueryDirectoryFile failed with NTSTATUS 0x" + unchecked((uint)result).ToString("X8"));

                int offset = 0;
                while (true)
                {
                    uint next = unchecked((uint)Marshal.ReadInt32(buffer, offset));
                    uint byteLength = unchecked((uint)Marshal.ReadInt32(buffer, offset + 8));
                    if ((byteLength & 1) != 0 || byteLength > 65500) throw new IOException("Invalid directory entry length");
                    string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, offset + 12), checked((int)byteLength / 2));
                    if (name != "." && name != "..") names.Add(name);
                    if (next == 0) break;
                    if (next > 65536 - offset - 12) throw new IOException("Invalid directory entry offset");
                    offset = checked(offset + (int)next);
                }
            }
            return names.ToArray();
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public static void CreateFixtureRoot(string path)
    {
        if (!CreateDirectoryW(path, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static void DeleteDirectoryLink(string path)
    {
        if (!RemoveDirectoryW(path)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void VerifyDirectory(SafeFileHandle handle)
    {
        IoStatusBlock status = new IoStatusBlock();
        FileAttributeTagInformation info;
        int result = NtQueryInformationFile(handle, ref status, out info, (uint)Marshal.SizeOf<FileAttributeTagInformation>(), FileAttributeTagInformationClass);
        if (result < 0) throw new IOException("NtQueryInformationFile failed with NTSTATUS 0x" + unchecked((uint)result).ToString("X8"));
        if ((info.FileAttributes & FileAttributeDirectory) == 0) throw new IOException("Opened object is not a directory");
        if ((info.FileAttributes & FileAttributeReparsePoint) != 0) throw new IOException("Reparse points are not accepted");
    }
}
'@

$base = Join-Path ([IO.Path]::GetTempPath()) ('mca-handle-enum-' + [Guid]::NewGuid().ToString('N'))
$parentPath = Join-Path $base 'parent'
$alternatePath = Join-Path $base 'alternate'
$junctionPath = Join-Path $base 'ancestor-junction'
$sessionPath = Join-Path $parentPath 'session'
$alternateSessionPath = Join-Path $alternatePath 'session'
$leafLinkPath = Join-Path $parentPath 'session-link'
$firstAncestorPath = Join-Path $base 'first-ancestor'
$ordinaryAncestorPath = Join-Path $base 'ordinary-ancestor'
$deepJunctionPath = Join-Path $ordinaryAncestorPath 'deep-ancestor'
$savedSessionPath = Join-Path $parentPath 'session-original'
$volumeRootHandle = $null
$rootWalk = $null
$raceWalk = $null
$replacementWalk = $null
$raceGate = $null
$raceTask = $null
$sessionReplacementIsLink = $false
$firstJunctionIsLink = $false
$deepJunctionIsLink = $false
$preserveFixture = $false
$parentHandle = $null
$sessionHandle = $null
$reopened = $null
$aliasHandle = $null
$junctionIsLink = $false
$leafIsLink = $false
$baseCreated = $false
function Remove-SyntheticPath([string] $path, [bool] $isDirectoryLink) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  if ($isDirectoryLink) {
    [NativeDirectoryProbe]::DeleteDirectoryLink($path)
    return
  }
  [IO.Directory]::Delete($path, $true)
}

try {
  [NativeDirectoryProbe]::CreateFixtureRoot($base)
  $baseCreated = $true
  $null = [IO.Directory]::CreateDirectory($sessionPath)
  $null = [IO.Directory]::CreateDirectory($alternateSessionPath)
  [IO.File]::WriteAllText((Join-Path $sessionPath 'original.marker'), 'synthetic')
  [IO.File]::WriteAllText((Join-Path $alternateSessionPath 'replacement.marker'), 'synthetic')
  $null = [IO.Directory]::CreateDirectory($ordinaryAncestorPath)
  $null = New-Item -ItemType Junction -Path $firstAncestorPath -Target $alternatePath
  $firstJunctionIsLink = $true
  $null = New-Item -ItemType Junction -Path $deepJunctionPath -Target $alternatePath
  $deepJunctionIsLink = $true

  $parentHandle = [NativeDirectoryProbe]::OpenPath($parentPath)
  $sessionHandle = [NativeDirectoryProbe]::OpenChild($parentHandle, 'session')
  $identityBefore = [NativeDirectoryProbe]::Identity($sessionHandle)

  $volumeMountRoot = [IO.Path]::GetPathRoot($base)
  $relativeBase = [IO.Path]::GetRelativePath($volumeMountRoot, $base)
  $baseComponentIndex = ($relativeBase -split '\\').Length - 1
  $relativeSession = $relativeBase + '\parent\session'
  $volumeRootHandle = [NativeDirectoryProbe]::OpenVolumeRoot($volumeMountRoot)
  $rootVolumeSerial = [NativeDirectoryProbe]::VolumeSerial($volumeRootHandle)
  $rootIdentity = [NativeDirectoryProbe]::Identity($volumeRootHandle)
  if ([String]::IsNullOrEmpty($rootIdentity)) { throw 'Volume-root file identity was unavailable' }
  $rootWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $relativeSession, $rootVolumeSerial, $baseComponentIndex)
  if ($rootWalk.Identities.Length -ne (($relativeSession -split '\\').Length) -or $rootWalk.Identities[-1] -ne $identityBefore) { throw 'Volume-root walk did not preserve the synthetic session identity' }
  $rootEntries = [NativeDirectoryProbe]::Enumerate($rootWalk.FinalHandle)
  if ($rootEntries -notcontains 'original.marker' -or $rootEntries -contains 'replacement.marker' -or [NativeDirectoryProbe]::VolumeSerial($rootWalk.FinalHandle) -ne $rootVolumeSerial) { throw 'Volume-root handle enumeration did not match the owned synthetic directory' }
  $rootWalk.Dispose()
  $rootWalk = $null

  $firstJunctionRejected = $false
  try {
    $replacementWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $relativeBase + '\first-ancestor\session', $rootVolumeSerial, $baseComponentIndex)
  }
  catch { $firstJunctionRejected = $_.Exception.ToString().Contains('Reparse points are not accepted') }
  finally { if ($replacementWalk) { $replacementWalk.Dispose(); $replacementWalk = $null } }
  if (-not $firstJunctionRejected) { throw 'Volume-root walk did not reject the first synthetic ancestor junction' }

  $deepJunctionRejected = $false
  try {
    $replacementWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $relativeBase + '\ordinary-ancestor\deep-ancestor\session', $rootVolumeSerial, $baseComponentIndex)
  }
  catch { $deepJunctionRejected = $_.Exception.ToString().Contains('Reparse points are not accepted') }
  finally { if ($replacementWalk) { $replacementWalk.Dispose(); $replacementWalk = $null } }
  if (-not $deepJunctionRejected) { throw 'Volume-root walk did not reject a deeper synthetic ancestor junction' }

  $dotDotRejected = $false
  try { $replacementWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, '..\outside', $rootVolumeSerial, 0) }
  catch { $dotDotRejected = $_.Exception.ToString().Contains('Invalid relative path component') }
  finally { if ($replacementWalk) { $replacementWalk.Dispose(); $replacementWalk = $null } }
  if (-not $dotDotRejected) { throw 'Volume-root walk accepted a parent-directory component' }

  $absoluteRejected = $false
  try { $replacementWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $sessionPath, $rootVolumeSerial, 0) }
  catch { $absoluteRejected = $_.Exception.ToString().Contains('A relative path is required') }
  finally { if ($replacementWalk) { $replacementWalk.Dispose(); $replacementWalk = $null } }
  if (-not $absoluteRejected) { throw 'Volume-root walk accepted an absolute path' }
  $initialEntries = [NativeDirectoryProbe]::Enumerate($sessionHandle)
  if ($initialEntries -notcontains 'original.marker' -or $initialEntries -contains 'replacement.marker') { throw 'Initial handle enumeration did not match the synthetic session' }

  $null = New-Item -ItemType Junction -Path $leafLinkPath -Target $alternateSessionPath
  $leafIsLink = $true
  $leafAttributes = [IO.File]::GetAttributes($leafLinkPath)
  if (($leafAttributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { throw 'Synthetic leaf link was not created as a reparse point' }
  $leafPathRejected = $false
  try { $reopened = [NativeDirectoryProbe]::OpenPath($leafLinkPath) }
  catch {
    $rejection = $_.Exception
    while ($rejection.InnerException) { $rejection = $rejection.InnerException }
    $leafPathRejected = $rejection.Message -eq 'Reparse points are not accepted'
  }
  finally { if ($reopened) { $reopened.Dispose(); $reopened = $null } }
  if (-not $leafPathRejected) { throw 'Direct open did not reject the synthetic leaf junction' }
  $leafOpenSucceeded = $false
  $leafFailure = $null
  try {
    $reopened = [NativeDirectoryProbe]::OpenChild($parentHandle, 'session-link')
    $leafOpenSucceeded = $true
  }
  catch {
    $rejection = $_.Exception
    while ($rejection.InnerException) { $rejection = $rejection.InnerException }
    $leafFailure = $rejection.Message
  }
  finally { if ($reopened) { $reopened.Dispose(); $reopened = $null } }
  if ($leafOpenSucceeded -or ($leafFailure -ne 'Reparse points are not accepted' -and $leafFailure -notlike 'NtCreateFile failed with NTSTATUS 0x*')) { throw 'Synthetic leaf reparse open did not fail closed' }

  $null = New-Item -ItemType Junction -Path $junctionPath -Target $alternatePath
  $junctionIsLink = $true
  $junctionRejected = $false
  try { $reopened = [NativeDirectoryProbe]::OpenPath($junctionPath) }
  catch {
    $rejection = $_.Exception
    while ($rejection.InnerException) { $rejection = $rejection.InnerException }
    $junctionRejected = $rejection.Message -eq 'Reparse points are not accepted'
  }
  finally { if ($reopened) { $reopened.Dispose(); $reopened = $null } }
  if (-not $junctionRejected) { throw 'A synthetic ancestor junction was not rejected when opened directly' }

  $aliasPath = Join-Path $junctionPath 'session'
  $aliasHandle = [NativeDirectoryProbe]::OpenPath($aliasPath)
  $aliasIdentity = [NativeDirectoryProbe]::Identity($aliasHandle)
  $aliasEntries = [NativeDirectoryProbe]::Enumerate($aliasHandle)
  if ($aliasIdentity -eq $identityBefore -or $aliasEntries -notcontains 'replacement.marker' -or $aliasEntries -contains 'original.marker') { throw 'Expected ancestor-junction substitution was not observed by path-based open' }

  $reopened = [NativeDirectoryProbe]::OpenChild($parentHandle, 'session')
  if ([NativeDirectoryProbe]::Identity($reopened) -ne $identityBefore) { throw 'Handle-relative open changed identity after ancestor substitution' }
  $reopened.Dispose()
  $reopened = $null
  $afterAlias = [NativeDirectoryProbe]::Enumerate($sessionHandle)
  if ([NativeDirectoryProbe]::Identity($sessionHandle) -ne $identityBefore -or $afterAlias -notcontains 'original.marker' -or $afterAlias -contains 'replacement.marker') { throw 'Held handle enumeration changed after creating a substitute ancestor path' }

  $raceWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $relativeSession, $rootVolumeSerial, $baseComponentIndex)
  if ($raceWalk.Identities[-1] -ne $identityBefore) { throw 'Controlled replacement did not start from the original synthetic identity' }
  $raceGate = [Threading.ManualResetEventSlim]::new($false)
  $raceTask = [NativeDirectoryProbe]::StartMoveAfterSignal($sessionPath, $savedSessionPath, $raceGate)
  $raceGate.Set()
  $duringRaceEntries = [NativeDirectoryProbe]::Enumerate($raceWalk.FinalHandle)
  if ($duringRaceEntries -notcontains 'original.marker' -or $duringRaceEntries -contains 'replacement.marker') { throw 'Concurrent fixture enumeration left the held synthetic directory' }
  if (-not $raceTask.Wait(3000)) {
    $preserveFixture = $true
    throw 'Controlled replacement worker did not finish within the bounded wait'
  }
  $moveResult = $raceTask.Result
  if ($moveResult -eq 0) {
    throw 'Rename unexpectedly succeeded while the handle chain denied delete sharing'
  }
  if ($moveResult -ne 5 -and $moveResult -ne 32) { throw "Controlled replacement failed with unexpected Win32 error $moveResult" }
  $raceWalk.Dispose()
  $raceWalk = $null
  $raceGate.Dispose()
  $raceGate = $null

  [IO.Directory]::Move($sessionPath, $savedSessionPath)
  $null = New-Item -ItemType Junction -Path $sessionPath -Target $alternateSessionPath
  $sessionReplacementIsLink = $true
  $replacementAttributes = [IO.File]::GetAttributes($sessionPath)
  if (($replacementAttributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { throw 'Post-release synthetic replacement was not a reparse point' }
  $replacementRejected = $false
  try { $replacementWalk = [NativeDirectoryProbe]::WalkFromVolumeRoot($volumeRootHandle, $relativeSession, $rootVolumeSerial, $baseComponentIndex) }
  catch { $replacementRejected = $_.Exception.ToString().Contains('Reparse points are not accepted') }
  finally { if ($replacementWalk) { $replacementWalk.Dispose(); $replacementWalk = $null } }
  if (-not $replacementRejected) { throw 'Volume-root walk accepted the post-release synthetic junction replacement' }
  Remove-SyntheticPath $sessionPath $true
  $sessionReplacementIsLink = $false
  if (-not (Test-Path -LiteralPath (Join-Path $alternateSessionPath 'replacement.marker'))) { throw 'Removing the owned replacement junction removed its target' }

  'PASS volume-root walk, component identity and reparse rejection, bounded replacement, invalid paths, and owned cleanup'
} finally {
  if ($raceTask -and -not $raceTask.IsCompleted) {
    if (-not $raceTask.Wait(2000)) {
      $preserveFixture = $true
    }
  }
  if ($replacementWalk) { $replacementWalk.Dispose() }
  if ($rootWalk) { $rootWalk.Dispose() }
  if ($raceWalk) { $raceWalk.Dispose() }
  if ($raceGate) { $raceGate.Dispose() }
  if ($reopened) { $reopened.Dispose() }
  if ($aliasHandle) { $aliasHandle.Dispose() }
  if ($sessionHandle) { $sessionHandle.Dispose() }
  if ($parentHandle) { $parentHandle.Dispose() }
  if ($volumeRootHandle) { $volumeRootHandle.Dispose() }
  if ($baseCreated -and -not $preserveFixture) {
    if ($sessionReplacementIsLink) { Remove-SyntheticPath $sessionPath $true }
    Remove-SyntheticPath $leafLinkPath $leafIsLink
    Remove-SyntheticPath $junctionPath $junctionIsLink
    Remove-SyntheticPath $firstAncestorPath $firstJunctionIsLink
    Remove-SyntheticPath $deepJunctionPath $deepJunctionIsLink
    Remove-SyntheticPath $parentPath $false
    Remove-SyntheticPath $alternatePath $false
    Remove-SyntheticPath $base $false
  } elseif ($preserveFixture) {
    Write-Warning 'Synthetic fixture preserved because the controlled mutator did not settle'
  }
}
