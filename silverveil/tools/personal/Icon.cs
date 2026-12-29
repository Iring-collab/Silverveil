// Build the application icon from simple vectors. No external art or fonts.
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
class AppIcon {
    static void Main(string[] args) {
        using(Bitmap bmp=new Bitmap(256,256))
        using(Graphics g=Graphics.FromImage(bmp))
        using(MemoryStream s=new MemoryStream()) {
            g.SmoothingMode=SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using(var fill=new LinearGradientBrush(new Point(30,12),new Point(212,229),Color.FromArgb(97,76,157),Color.FromArgb(26,23,57))){
                g.FillEllipse(fill,3,3,250,250);
            }
            g.TranslateTransform(128,128);
            using(var pen=new Pen(Color.FromArgb(199,222,211,255),3)){
                g.DrawEllipse(pen,-93,-93,186,186);
                g.RotateTransform(-29);
                g.DrawEllipse(pen,-118,-41,236,82);
                g.FillEllipse(Brushes.AliceBlue,78,-29,14,14);
                g.RotateTransform(41);
            }
            var p=new GraphicsPath();
            p.AddBezier(0,-90,4,-20,18,-7,68,0);
            p.AddBezier(68,0,18,7,4,20,0,90);
            p.AddBezier(0,90,-4,20,-18,7,-68,0);
            p.AddBezier(-68,0,-18,-7,-4,-20,0,-90);
            g.FillPath(Brushes.Lavender,p);
            g.FillPolygon(Brushes.White,new Point[]{new Point(0,-55),new Point(6,-5),new Point(43,0),new Point(6,5),new Point(0,55),new Point(-6,5),new Point(-43,0),new Point(-6,-5)});
            bmp.Save(s,ImageFormat.Png);
            using(var b=new BinaryWriter(File.Open(args[0],FileMode.Create))){
                b.Write((ushort)0);b.Write((ushort)1);b.Write((ushort)1);
                b.Write((int)0);b.Write((ushort)1);b.Write((ushort)32);
                b.Write((int)s.Length);b.Write((int)22);b.Write(s.ToArray());
            }
        }
    }
}
