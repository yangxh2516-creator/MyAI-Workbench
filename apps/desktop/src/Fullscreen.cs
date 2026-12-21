using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Runs only while the island exists. Keep all coordinates in the same Win32
// coordinate space, including on mixed-DPI displays and negative desktops.
internal static class Fullscreen {
    [StructLayout(LayoutKind.Sequential)]
    internal struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { public int size; public Rect bounds, work; public uint flags; }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point origin);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int awareness);

    internal static bool Covers(Rect display, Rect client, string windowClass) {
        if (windowClass == "Progman" || windowClass == "WorkerW" ||
            windowClass == "Shell_TrayWnd" || windowClass == "Shell_SecondaryTrayWnd") return false;
        // Check the client area, not the invisible resize borders of maximized windows.
        return client.left <= display.left && client.top <= display.top &&
               client.right >= display.right && client.bottom >= display.bottom;
    }

    internal static bool? Check(IntPtr panel, IntPtr foreground) {
        if (foreground == IntPtr.Zero) return null; // focus transition
        if (foreground == panel || foreground == GetShellWindow() || IsIconic(foreground)) return false;
        // With auto-hide taskbars, a maximized custom title bar can fill the screen.
        const int style = -16, caption = 0x00C00000;
        if (IsZoomed(foreground) && (GetWindowLong(foreground, style) & caption) == caption) return false;
        var display = new MonitorInfo { size = Marshal.SizeOf(typeof(MonitorInfo)) };
        Rect client;
        var origin = new Point();
        if (!GetMonitorInfo(MonitorFromWindow(panel, 2), ref display) ||
            !GetClientRect(foreground, out client) || !ClientToScreen(foreground, ref origin)) return null;
        client.left += origin.x; client.right += origin.x;
        client.top += origin.y; client.bottom += origin.y;
        var name = new StringBuilder(64);
        GetClassName(foreground, name, name.Capacity);
        return Covers(display.bounds, client, name.ToString());
    }

    static void Main(string[] args) {
        if (args.Length != 2) return;
        SetProcessDpiAwareness(2);
        var panel = new IntPtr(long.Parse(args[0]));
        uint pid, owner = uint.Parse(args[1]);
        bool? last = null;
        // A destroyed panel (including an unexpected parent exit) ends the monitor.
        while (GetWindowThreadProcessId(panel, out pid) != 0 && pid == owner) {
            var hidden = Check(panel, GetForegroundWindow());
            if (hidden.HasValue && hidden != last) {
                Console.WriteLine(hidden.Value ? "1" : "0");
                last = hidden;
            }
            Thread.Sleep(350);
        }
    }
}
