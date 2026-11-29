import { execFileSync } from 'node:child_process';

// Only use on newly created disposable test directories.
export function setPrivateFixtureAcl(directory) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($user, $system)) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
}
[System.IO.Directory]::SetAccessControl($env:MEC_TEST_PRIVATE_DIRECTORY, $acl)
`;
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      {
        env: { ...process.env, MEC_TEST_PRIVATE_DIRECTORY: directory },
        stdio: 'pipe',
        windowsHide: true,
      },
    );
  } catch {
    throw new Error('Unable to configure Windows test fixture ACL');
  }
}
