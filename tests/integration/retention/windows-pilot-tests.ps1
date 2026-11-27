$ErrorActionPreference = 'Stop'

# The hosted runner is elevated. Set the test process's default owner to its
# user, without changing the account, existing files, or production checks.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class PilotTestToken {
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(IntPtr token, int info, IntPtr data, int size);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static void SetOwnerToUser() {
        IntPtr token;
        if (!OpenProcessToken(Process.GetCurrentProcess().Handle, 0x0088, out token))
            throw new Win32Exception();
        IntPtr sid = IntPtr.Zero;
        IntPtr owner = IntPtr.Zero;
        try {
            var user = WindowsIdentity.GetCurrent().User;
            byte[] bytes = new byte[user.BinaryLength];
            user.GetBinaryForm(bytes, 0);
            sid = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, sid, bytes.Length);
            owner = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(owner, sid);
            if (!SetTokenInformation(token, 4, owner, IntPtr.Size))
                throw new Win32Exception();
        } finally {
            if (owner != IntPtr.Zero) Marshal.FreeHGlobal(owner);
            if (sid != IntPtr.Zero) Marshal.FreeHGlobal(sid);
            CloseHandle(token);
        }
    }
}
'@
try {
  [PilotTestToken]::SetOwnerToUser()
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  if ($identity.Owner -ne $identity.User) { throw 'owner mismatch' }
} catch {
  throw 'Unable to set the Windows test token default owner'
}

node --test scripts/pilot/ownership.test.mjs tests/integration/retention/pilot-schedule.test.mjs tests/integration/retention/private-access.test.mjs
exit $LASTEXITCODE
