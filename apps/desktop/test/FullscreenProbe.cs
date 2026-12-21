using System;
using System.Windows.Forms;

internal static class FullscreenProbe {
    static Fullscreen.Rect Area(int x, int y, int w, int h) {
        return new Fullscreen.Rect { left=x, top=y, right=x+w, bottom=y+h };
    }
    static void Main() {
        var left = Area(-1920, 0, 1920, 1080);
        if (!Fullscreen.Covers(left, left, "Game") ||
            Fullscreen.Covers(left, Area(0, 0, 1920, 1080), "Game") ||
            Fullscreen.Covers(left, Area(-1920, 0, 1920, 1040), "Maximized") ||
            Fullscreen.Covers(left, left, "WorkerW") || Fullscreen.Covers(left, left, "Progman"))
            throw new Exception("Monitor coverage or desktop exclusion failed");

        // Real Windows handles without showing a window or taking focus.
        using (var panel = new Form())
        using (var game = new Form()) {
            var monitor = Screen.FromHandle(panel.Handle);
            game.FormBorderStyle = FormBorderStyle.None;
            game.StartPosition = FormStartPosition.Manual;
            game.Bounds = monitor.Bounds;
            if (Fullscreen.Check(panel.Handle, game.Handle) != true)
                throw new Exception("Borderless fullscreen missed");
            game.Width /= 2;
            if (Fullscreen.Check(panel.Handle, game.Handle) != false ||
                Fullscreen.Check(panel.Handle, panel.Handle) != false ||
                Fullscreen.Check(panel.Handle, IntPtr.Zero) != null)
                throw new Exception("Windowed or focus transition misclassified");
        }
    }
}
