// Windows desktop entry for the portable Silverveil app. No service or autorun.
// The user's browser renders the local interface. Neither the session address
// nor the ephemeral API token is written into a shortcut or log.
using System;
using System.IO;
using System.Text;
using System.Net;
using System.Diagnostics;
using System.Windows.Forms;
using System.Threading.Tasks;
using System.Reflection;
[assembly: AssemblyTitle("Silverveil")]
[assembly: AssemblyProduct("Silverveil Personal")]
[assembly: AssemblyVersion("0.3.1.0")]

class Desktop {
    static bool Probe(Uri uri, string op) {
        var req=(HttpWebRequest)WebRequest.Create(uri.GetLeftPart(UriPartial.Authority)+"/api");
        req.Proxy=null;
        req.Method="POST";
        req.ContentType="application/json";
        req.Headers["Origin"]=uri.GetLeftPart(UriPartial.Authority);
        req.Headers["X-Silverveil"]=uri.Fragment.Substring(1);
        req.Timeout=10000;
        var body=Encoding.UTF8.GetBytes("{\"op\":\""+op+"\"}");
        req.ContentLength=body.Length;
        using(var output=req.GetRequestStream()) output.Write(body,0,body.Length);
        using(var resp=(HttpWebResponse)req.GetResponse())
        using(var reader=new StreamReader(resp.GetResponseStream())) {
            var text=reader.ReadToEnd();
            return resp.StatusCode==HttpStatusCode.OK && (op=="exit" || text.Contains("\"character\""));
        }
    }

    [STAThread]
    static int Main(string[] args) {
        bool check=args.Length==1 && args[0]=="--self-test";
        string folder=AppDomain.CurrentDomain.BaseDirectory;
        string app=Path.Combine(folder,"app");
        string home=Path.GetFullPath(Path.Combine(folder,"..","Silverveil 个人资料"));
        if(check) home=Path.Combine(folder,"verify-"+Guid.NewGuid().ToString("N"));
        Process p=null;
        int code=1;
        try {
            var psi=new ProcessStartInfo(Path.Combine(app,"runtime","node.exe"),"silverveil/src/personal/server.mjs --desktop");
            psi.UseShellExecute=false;
            psi.CreateNoWindow=true;
            psi.WorkingDirectory=app;
            psi.RedirectStandardOutput=true;
            psi.RedirectStandardError=true;
            psi.StandardOutputEncoding=new UTF8Encoding(false);
            psi.StandardErrorEncoding=new UTF8Encoding(false);
            psi.EnvironmentVariables["SV_PERSONAL_HOME"]=home;
            psi.EnvironmentVariables.Remove("NODE_OPTIONS");
            psi.EnvironmentVariables.Remove("NODE_PATH");
            psi.EnvironmentVariables.Remove("SV_PYTHON");
            psi.EnvironmentVariables.Remove("SV_TEST_LOG");
            p=Process.Start(psi);
            var ready=p.StandardOutput.ReadLineAsync();
            if(!ready.Wait(60000)) throw new Exception("等待本机应用启动超时。");
            string line=ready.Result;
            if(!check && line=="opened") return 0;
            Uri uri;
            if(!Uri.TryCreate(line,UriKind.Absolute,out uri) || uri.Scheme!="http" ||
              uri.Host!="127.0.0.1" || uri.Fragment.Length!=65) {
                string detail=p.HasExited ? p.StandardError.ReadToEnd().Trim() : "";
                if(detail.Length>130) detail="";
                throw new Exception(String.IsNullOrEmpty(detail)?"无法打开本机资料，请检查应用文件是否齐全。":detail);
            }
            if(check){
                if(!Probe(uri,"state")||!Probe(uri,"exit")||!p.WaitForExit(5000)||p.ExitCode!=0)
                    throw new Exception("本机启动测试未通过。");
            } else {
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri){UseShellExecute=true});
                p.WaitForExit();
            }
            code=p.ExitCode;
        } catch(Exception e){
            if(p!=null && !p.HasExited) p.Kill();
            if(!check) MessageBox.Show(e.Message,"Silverveil",MessageBoxButtons.OK,MessageBoxIcon.Information);
        } finally {
            if(p!=null) p.Dispose();
            if(check && Directory.Exists(home)) Directory.Delete(home,true);
        }
        return code;
    }
}
