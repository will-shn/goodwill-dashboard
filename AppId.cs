// Gives the dashboard its own taskbar identity (Windows "AppUserModelID"), so its Edge window groups under the
// Markets shortcut and icon instead of under Edge. Loaded by launch.ps1 and make-shortcut.ps1 with Add-Type.
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class AppId
{
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct PropertyKey { public Guid fmtid; public uint pid; public PropertyKey(Guid g, uint p) { fmtid = g; pid = p; } }

    // PROPVARIANT holding a string (VT_LPWSTR = 31); 24 bytes on 64-bit
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PropVariant { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        void GetCount(out uint count);
        void GetAt(uint i, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant v);
        void SetValue(ref PropertyKey key, ref PropVariant v);
        void Commit();
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink { }

    [DllImport("shell32.dll")]
    static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore store);

    static readonly Guid Fmt = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
    static PropertyKey Id = new PropertyKey(Fmt, 5), RelaunchCommand = new PropertyKey(Fmt, 2),
                       RelaunchIcon = new PropertyKey(Fmt, 3), RelaunchName = new PropertyKey(Fmt, 4);

    static void Set(IPropertyStore s, PropertyKey k, string value)
    {
        var v = new PropVariant { vt = 31, p = Marshal.StringToCoTaskMemUni(value) };
        try { s.SetValue(ref k, ref v); } finally { Marshal.FreeCoTaskMem(v.p); }
    }

    // Window: relaunch details first (so pinning from the window pins the launcher), then the ID itself.
    public static void SetForWindow(IntPtr hwnd, string id, string relaunchCommand, string icon, string name)
    {
        var iid = typeof(IPropertyStore).GUID;
        IPropertyStore s;
        Marshal.ThrowExceptionForHR(SHGetPropertyStoreForWindow(hwnd, ref iid, out s));
        try
        {
            Set(s, RelaunchCommand, relaunchCommand);
            Set(s, RelaunchIcon, icon);
            Set(s, RelaunchName, name);
            Set(s, Id, id);
        }
        finally { Marshal.ReleaseComObject(s); }
    }

    public static string GetForWindow(IntPtr hwnd)
    {
        var iid = typeof(IPropertyStore).GUID;
        IPropertyStore s;
        Marshal.ThrowExceptionForHR(SHGetPropertyStoreForWindow(hwnd, ref iid, out s));
        try { PropVariant v; s.GetValue(ref Id, out v); return v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; }
        finally { Marshal.ReleaseComObject(s); }
    }

    // Shortcut (.lnk): store the same ID so the pinned shortcut and the window are one taskbar button.
    public static void SetForShortcut(string lnkPath, string id)
    {
        var link = new ShellLink();
        try
        {
            ((IPersistFile)link).Load(lnkPath, 2 /* STGM_READWRITE */);
            var s = (IPropertyStore)link;
            Set(s, Id, id);
            s.Commit();
            ((IPersistFile)link).Save(lnkPath, true);
        }
        finally { Marshal.ReleaseComObject(link); }
    }
}
