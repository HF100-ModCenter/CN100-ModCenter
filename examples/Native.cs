using System.Runtime.InteropServices;

static unsafe class Native
{
    const string User="user32.dll", Gdi="gdi32.dll";
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    public struct WindowClass
    {
        public uint style;
        public delegate* unmanaged[Stdcall]<nint,uint,nint,nint,nint> proc;
        public int clsExtra, wndExtra;
        public nint instance, icon, cursor, background, menu;
        public char* name;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct Message { public nint window; public uint code; public nint w,l; public uint time; public int x,y,priv; }
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect(int l,int t,int r,int b) { public int left=l, top=t, right=r, bottom=b; }
    [StructLayout(LayoutKind.Sequential)]
    public struct DrawItem
    {
        public uint type,id,index,action,state;
        public nint window,dc;
        public Rect bounds;
        public nuint data;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct FilePicker
    {
        public int size;
        public nint owner, instance;
        public char* filter;
        public nint custom;
        public int maxCustom,filterIndex;
        public char* file;
        public int capacity;
        public nint title;
        public int maxTitle;
        public nint directory,caption;
        public uint flags;
        public short offset,ext;
        public char* defaultExt;
        public nint user,hook,template,reserved;
        public int reserved2,flagsEx;
    }
    public static string? Choose(nint owner, string filter,bool save=false)
    {
        char* buffer=stackalloc char[8192];
        buffer[0]='\0';
        fixed(char* options=filter, ext="p8")
        {
            var picker=new FilePicker { size=sizeof(FilePicker),owner=owner,filter=options,file=buffer,capacity=8192,
                flags=0x80808u | (save ? 2u : 4096u), defaultExt=save ? ext : null };
            return (save ? GetSaveFileNameW(ref picker) : GetOpenFileNameW(ref picker)) ? new string(buffer) : null;
        }
    }
    public static string Text(nint window)
    {
        int n=GetWindowTextLengthW(window)+1;
        var buffer=new char[n];
        fixed(char* p=buffer) return new string(p,0,GetWindowTextW(window,p,n));
    }
    public static void Detach()
    {
        if (GetConsoleProcessList(out _,1)==1) FreeConsole();
    }

    [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList(out uint pid,int n);
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("comdlg32.dll")] static extern bool GetOpenFileNameW(ref FilePicker pick);
    [DllImport("comdlg32.dll")] static extern bool GetSaveFileNameW(ref FilePicker pick);
    [DllImport(User)] public static extern ushort RegisterClassW(ref WindowClass wc);
    [DllImport(User)] public static extern nint DefWindowProcW(nint h,uint msg,nint w,nint l);
    [DllImport(User)] public static extern nint LoadCursorW(nint instance,int cursor);
    [DllImport(User)] public static extern int GetSystemMetrics(int index);
    [DllImport(User)] public static extern bool AdjustWindowRect(ref Rect rect,uint style,bool menu);
    [DllImport(User,CharSet=CharSet.Unicode)] public static extern nint CreateWindowExW(uint ex,string cls,string text,
        uint style,int x,int y,int w,int h,nint parent,nint id,nint instance,nint data);
    [DllImport(User)] public static extern bool ShowWindow(nint h,int cmd);
    [DllImport(User)] public static extern bool EnableWindow(nint h,bool enabled);
    [DllImport(User)] public static extern bool DestroyWindow(nint h);
    [DllImport(User)] public static extern bool IsDialogMessageW(nint h,ref Message msg);
    [DllImport(User)] public static extern int GetMessageW(out Message msg,nint h,uint first,uint last);
    [DllImport(User)] public static extern bool TranslateMessage(ref Message msg);
    [DllImport(User)] public static extern nint DispatchMessageW(ref Message msg);
    [DllImport(User)] public static extern void PostQuitMessage(int code);
    [DllImport(User)] public static extern bool PostMessageW(nint h,uint msg,nint w,nint l);
    [DllImport(User)] public static extern nint SendMessageW(nint h,uint msg,nint w,nint l);
    [DllImport(User,EntryPoint="SendMessageW",CharSet=CharSet.Unicode)] public static extern nint SendText(nint h,uint msg,nint w,string text);
    [DllImport(User,CharSet=CharSet.Unicode)] public static extern int MessageBoxW(nint h,string text,string title,uint flags);
    [DllImport(User,CharSet=CharSet.Unicode)] public static extern bool SetWindowTextW(nint h,string value);
    [DllImport(User)] static extern int GetWindowTextLengthW(nint h);
    [DllImport(User)] static extern int GetWindowTextW(nint h,char* text,int length);
    [DllImport(User)] public static extern int FillRect(nint dc,ref Rect rect,nint brush);
    [DllImport(User,CharSet=CharSet.Unicode)] public static extern int DrawTextW(nint dc,string value,int length,ref Rect rect,uint flags);
    [DllImport(User)] public static extern bool DrawFocusRect(nint dc,ref Rect rect);
    [DllImport(Gdi)] public static extern nint CreateSolidBrush(uint color);
    [DllImport(Gdi)] public static extern int SetBkMode(nint dc,int mode);
    [DllImport(Gdi)] public static extern uint SetTextColor(nint dc,uint color);
    [DllImport(Gdi)] public static extern nint SelectObject(nint dc,nint obj);
    [DllImport(Gdi)] public static extern bool DeleteObject(nint obj);
    [DllImport(Gdi,CharSet=CharSet.Unicode)] public static extern nint CreateFontW(int height,int width,int escapement,
        int orientation,int weight,uint italic,uint underline,uint strikeout,uint charset,uint precision,uint clip,
        uint quality,uint pitch,string face);
}
