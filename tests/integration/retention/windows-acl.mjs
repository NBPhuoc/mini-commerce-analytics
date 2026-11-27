import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Set a private inherited Windows DACL, optionally adding Everyone for rejection tests. */
export async function windowsAcl(directory, allowEveryone = false) {
  if (process.platform !== 'win32') return;
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $identities = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
    if ($env:MEC_TEST_ALLOW_EVERYONE -eq '1') { $identities += 'S-1-1-0' }
    foreach ($id in $identities) {
      $principal = [System.Security.Principal.SecurityIdentifier]::new($id)
      $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $principal, [System.Security.AccessControl.FileSystemRights]::FullControl,
        $inheritance, [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($rule)
    }
    [System.IO.Directory]::SetAccessControl($env:MEC_TEST_ACL_DIRECTORY, $acl)
  `;
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: {
        ...process.env,
        MEC_TEST_ACL_DIRECTORY: directory,
        MEC_TEST_ALLOW_EVERYONE: allowEveryone ? '1' : '0',
      },
      windowsHide: true,
    },
  );
}
