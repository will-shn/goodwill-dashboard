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
    [ComImport, Guid("2D3468C1-36A7-43B6-AC24-D3F02FD9607A")] class EnumerableObjectCollection { }
    [ComImport, Guid("77F10CF0-3DB5-4966-B520-B7C54FD35ED6")] class DestinationList { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszFile, int cchMaxPath, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszName, int cchMaxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszDir, int cchMaxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszArgs, int cchMaxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszIconPath, int cchIconPath, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [ComImport, Guid("92CA9DCD-5622-4BBA-A805-5E9F541BD8C9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IObjectArray
    {
        void GetCount(out uint pcObjects);
        void GetAt(uint uiIndex, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
    }

    [ComImport, Guid("5632B1A4-E38A-400A-928A-D4CD63230295"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IObjectCollection
    {
        void GetCount(out uint pcObjects);
        void GetAt(uint uiIndex, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void AddObject([MarshalAs(UnmanagedType.IUnknown)] object punk);
        void AddFromArray(IObjectArray poaSource);
        void RemoveObjectAt(uint uiIndex);
        void Clear();
    }

    [ComImport, Guid("6332DEBF-87B5-4670-90C0-5E57B408A49E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ICustomDestinationList
    {
        void SetAppID([MarshalAs(UnmanagedType.LPWStr)] string pszAppID);
        void BeginList(out uint pcMinSlots, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void AppendCategory([MarshalAs(UnmanagedType.LPWStr)] string pszCategory, IObjectArray poa);
        void AppendKnownCategory(int category);
        void AddUserTasks(IObjectArray poaItems);
        void CommitList();
        void GetRemovedDestinations(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
        void DeleteList([MarshalAs(UnmanagedType.LPWStr)] string pszAppID);
        void AbortList();
    }

    [DllImport("shell32.dll")]
    static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore store);

    static readonly Guid Fmt = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
    static readonly Guid TitleFmt = new Guid("F29F85E0-4FF9-1068-AB91-08002B27B3D9");
    static PropertyKey Id = new PropertyKey(Fmt, 5), RelaunchCommand = new PropertyKey(Fmt, 2),
                       RelaunchIcon = new PropertyKey(Fmt, 3), RelaunchName = new PropertyKey(Fmt, 4),
                       TitleKey = new PropertyKey(TitleFmt, 2);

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

    // Native Windows Taskbar Jump List: tasks = [title, exe, args, workingDir, iconPath]
    public static void SetJumpList(string appId, string[][] tasks)
    {
        var list = (ICustomDestinationList)new DestinationList();
        var col = (IObjectCollection)new EnumerableObjectCollection();
        try
        {
            list.SetAppID(appId);
            uint minSlots;
            object removed;
            var arrIid = typeof(IObjectArray).GUID;
            list.BeginList(out minSlots, ref arrIid, out removed);
            if (removed != null) Marshal.ReleaseComObject(removed);
            foreach (var t in tasks)
            {
                if (t == null || t.Length < 5) continue;
                var sl = (IShellLinkW)new ShellLink();
                sl.SetPath(t[1]);
                sl.SetArguments(t[2]);
                sl.SetWorkingDirectory(t[3]);
                sl.SetIconLocation(t[4], 0);
                sl.SetDescription(t[0]);
                var ps = (IPropertyStore)sl;
                Set(ps, TitleKey, t[0]);
                ps.Commit();
                col.AddObject(sl);
            }
            list.AddUserTasks((IObjectArray)col);
            list.CommitList();
        }
        finally
        {
            Marshal.ReleaseComObject(col);
            Marshal.ReleaseComObject(list);
        }
    }
}
