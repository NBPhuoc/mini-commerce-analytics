import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const windowsCheck = String.raw`
$ErrorActionPreference = 'Stop'
if ($env:MEC_PRIVATE_KIND -eq 'directory') {
  $acl = [System.IO.Directory]::GetAccessControl($env:MEC_PRIVATE_CHECK_PATH)
} else {
  $acl = [System.IO.File]::GetAccessControl($env:MEC_PRIVATE_CHECK_PATH)
}
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
if ($owner -ne $identity) { exit 21 }
$descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All))
if ($null -eq $descriptor.DiscretionaryAcl) { exit 22 }
if ($env:MEC_PRIVATE_REQUIRE_PROTECTED -eq '1' -and -not $acl.AreAccessRulesProtected) { exit 23 }
$inheritableUser = $false
foreach ($ace in $descriptor.DiscretionaryAcl) {
  if ($ace.AceType -ne [System.Security.AccessControl.AceType]::AccessAllowed -and
      $ace.AceType -ne [System.Security.AccessControl.AceType]::AccessDenied) { exit 24 }
  if ($ace.AceType -eq [System.Security.AccessControl.AceType]::AccessAllowed -and
      $ace.SecurityIdentifier.Value -ne $identity -and $ace.SecurityIdentifier.Value -ne 'S-1-5-18') { exit 25 }
  if ($ace.AceType -eq [System.Security.AccessControl.AceType]::AccessAllowed -and
      $ace.SecurityIdentifier.Value -eq $identity -and
      (([int]$ace.AceFlags) -band 3) -eq 3 -and (([int]$ace.AceFlags) -band 4) -eq 0) { $inheritableUser = $true }
}
if ($env:MEC_PRIVATE_KIND -eq 'directory' -and -not $inheritableUser) { exit 26 }
`;

// Verification only: never repair permissions on an operator's path.
export async function assertPrivateAccess(
  path,
  {
    kind,
    protectedAcl = false,
    platform = process.platform,
    maxLinks = 1,
  } = {},
) {
  if (!['win32', 'linux'].includes(platform))
    throw new Error('Private archive access is unsupported on this platform');
  const info = await lstat(path);
  if (
    info.isSymbolicLink() ||
    (kind === 'directory'
      ? !info.isDirectory()
      : kind === 'file'
        ? !info.isFile()
        : true)
  ) {
    throw new Error('Private archive path has an invalid type');
  }
  if (kind === 'file' && (info.nlink < 1 || info.nlink > maxLinks)) {
    throw new Error(
      'Private archive file must have an allowed number of links',
    );
  }
  if (platform === 'linux') {
    if (
      typeof process.geteuid !== 'function' ||
      info.uid !== process.geteuid() ||
      (info.mode & 0o077) !== 0
    ) {
      throw new Error(
        'Archive path must be owned by the current user and private',
      );
    }
    return;
  }
  try {
    await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(windowsCheck, 'utf16le').toString('base64'),
      ],
      {
        env: {
          ...process.env,
          MEC_PRIVATE_CHECK_PATH: path,
          MEC_PRIVATE_REQUIRE_PROTECTED: protectedAcl ? '1' : '0',
          MEC_PRIVATE_KIND: kind,
        },
        windowsHide: true,
      },
    );
  } catch (error) {
    const reasons = {
      21: 'owner',
      22: 'null DACL',
      23: 'inherited DACL',
      24: 'unsupported ACE',
      25: 'untrusted ACE',
      26: 'missing file inheritance',
    };
    const reason = reasons[error.code] ?? 'PowerShell invocation or ACL read';
    throw new Error(`Unable to verify private Windows archive ACL: ${reason}`);
  }
}
