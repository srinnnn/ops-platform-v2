// Native Messaging host. No network, arbitrary-path or log-deletion operation.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class LogHost {
    const int FrameLimit=1024*1024, ChunkLimit=128*1024;
    static readonly string Tool=Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory);
    static readonly string Root=Path.Combine(Tool,"日志");
    static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
    static readonly JavaScriptSerializer Json=new JavaScriptSerializer { MaxJsonLength=FrameLimit, RecursionLimit=100 };
    static readonly Dictionary<string,Upload> Uploads=new Dictionary<string,Upload>();
    static readonly HashSet<string> Files=new HashSet<string>(new[]{"任务信息.json","完整结果.json","复核日志.jsonl","网页原始记录.json","网页部分采集.json","后台_原始快照.xlsx","原表_原始快照.xlsx","原表2_原始快照.xlsx","商品大表_原始快照.xlsx","品牌_原始快照.xlsx","原始_原始快照.xlsx","规则_原始快照.xlsx","规则_原始快照.xls","上架_原始快照.xlsx","分销_原始快照.xlsx","跟随_原始快照.xlsx","调价_原始快照.xlsx","输入数据快照.json"},StringComparer.Ordinal);
    sealed class Upload { public string Temp,Target; public FileStream Stream; public long Minimum; }
    static string Str(Dictionary<string,object> d,string k) { object v; return d.TryGetValue(k,out v)&&v is string?(string)v:""; }
    static bool Flag(Dictionary<string,object> d,string k) { object v; return d.TryGetValue(k,out v)&&v is bool&&(bool)v; }
    static long Num(Dictionary<string,object> d,string k) { object v;if(!d.TryGetValue(k,out v)||v is bool||v==null)throw new IOException("缺少数值："+k);long n=Convert.ToInt64(v);if(Convert.ToDecimal(v)!=n)throw new IOException("数值必须为整数");return n; }
    static void NoLink(string path) { if((File.Exists(path)||Directory.Exists(path))&&(File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)throw new IOException("日志路径包含链接或重定向，已停止写入"); }
    static bool TaskName(string name) { return name.Length<160&&!name.StartsWith(".")&&!name.Contains("..")&&name.IndexOfAny(Path.GetInvalidFileNameChars())<0&&(Regex.IsMatch(name,@"^\d{14}_[a-f0-9]{8}$")||Regex.IsMatch(name,@"^\d{8}_\d{6}(?:_\d{6})?_[a-f0-9]{8}$")||Regex.IsMatch(name,@"^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_.+_[a-f0-9]{8}$")); }
    static string[] Parts(Dictionary<string,object> d) { object o;if(!d.TryGetValue("path",out o)||!(o is IEnumerable)||o is string)throw new IOException("路径格式错误");var result=new List<string>();foreach(object v in (IEnumerable)o){if(!(v is string))throw new IOException("路径格式错误");result.Add((string)v);}if(result.Count>2||result.Count>0&&!TaskName(result[0])||result.Count>1&&!Files.Contains(result[1]))throw new IOException("只允许访问复核任务和既定记录文件");return result.ToArray(); }
    static string Resolve(string[] parts) { NoLink(Root);string path=Root;foreach(string p in parts){path=Path.GetFullPath(Path.Combine(path,p));if(!path.StartsWith(Root+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException("路径超出日志目录");NoLink(path);}return path; }
    static void EnsureRoot() { NoLink(Root);Directory.CreateDirectory(Root);NoLink(Root); }
    static Exception Missing(string path) { return new FileNotFoundException("未找到记录："+Path.GetFileName(path)); }
    static Upload GetUpload(Dictionary<string,object> d) { Upload upload;if(!Uploads.TryGetValue(Str(d,"token"),out upload))throw new IOException("写入会话不存在或已结束");NoLink(upload.Target);NoLink(Path.GetDirectoryName(upload.Target));return upload; }
    static void DisposeUpload(string token,bool remove) { Upload u;if(!Uploads.TryGetValue(token,out u))return;Uploads.Remove(token);try{u.Stream.Dispose();}finally{if(remove&&File.Exists(u.Temp))File.Delete(u.Temp);} }
    static object Handle(Dictionary<string,object> d) {
        EnsureRoot();string op=Str(d,"op");
        if(op=="ping")return new{protocol=1,version="1.0",root=Root,tool_directory=Tool};
        var parts=Parts(d);string path=Resolve(parts);
        if(op=="directory") {
            if(parts.Length>1)throw new IOException("任务目录格式错误");
            if(!Directory.Exists(path)){if(!Flag(d,"create"))throw Missing(path);if(File.Exists(path))throw new IOException("同名任务目录已占用");Directory.CreateDirectory(path);}
            return new{name=parts.Length==0?"日志":parts[0],kind="directory"};
        }
        if(op=="file") {
            if(parts.Length!=2||!Directory.Exists(Path.GetDirectoryName(path)))throw new IOException("任务目录不存在");
            if(!File.Exists(path)){if(!Flag(d,"create"))throw Missing(path);using(var stream=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.Read)){} }
            return new{name=parts[1],kind="file",size=new FileInfo(path).Length};
        }
        if(op=="entries") {
            if(parts.Length>1||!Directory.Exists(path))throw Missing(path);
            int offset=checked((int)Num(d,"offset"));if(offset<0)throw new IOException("分页位置无效");
            var names=Directory.GetFileSystemEntries(path).Where(p=>parts.Length==0?Directory.Exists(p)&&TaskName(Path.GetFileName(p)):File.Exists(p)&&Files.Contains(Path.GetFileName(p))).OrderBy(p=>p,StringComparer.Ordinal).Skip(offset).Take(101).ToArray();
            foreach(string p in names)NoLink(p);
            return new{entries=names.Take(100).Select(p=>new{name=Path.GetFileName(p),kind=Directory.Exists(p)?"directory":"file"}).ToArray(),more=names.Length>100};
        }
        if(op=="read") {
            if(parts.Length!=2||!File.Exists(path))throw Missing(path);
            long offset=Num(d,"offset");int count=checked((int)Num(d,"count"));if(offset<0||count<1||count>ChunkLimit)throw new IOException("读取范围无效");
            using(var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite)){if(offset>stream.Length)throw new IOException("读取位置超出文件");stream.Position=offset;byte[] bytes=new byte[Math.Min(count,stream.Length-offset)];int read=stream.Read(bytes,0,bytes.Length);return new{data=Convert.ToBase64String(bytes,0,read),size=stream.Length};}
        }
        if(op=="begin") {
            if(parts.Length!=2||!File.Exists(path))throw Missing(path);
            if(Uploads.Count>=16)throw new IOException("正在写入的文件过多");
            bool append=Flag(d,"keep");long original=new FileInfo(path).Length;
            if(parts[1]=="复核日志.jsonl"&&!append)throw new IOException("执行日志仅允许追加");
            if((parts[1].EndsWith("_原始快照.xlsx")||parts[1].EndsWith("_原始快照.xls"))&&original>0)throw new IOException("原始快照不允许覆盖");
            string token=Guid.NewGuid().ToString("N"),temp=Path.Combine(Path.GetDirectoryName(path),".pending-"+token);
            if(append)File.Copy(path,temp,false);
            var stream=new FileStream(temp,append?FileMode.Open:FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None);
            Uploads.Add(token,new Upload{Temp=temp,Target=path,Stream=stream,Minimum=parts[1]=="复核日志.jsonl"?original:0});
            return new{token=token};
        }
        if(op=="write") {
            Upload u=GetUpload(d);byte[] bytes=Convert.FromBase64String(Str(d,"data"));if(bytes.Length>ChunkLimit||u.Stream.Position<u.Minimum||u.Stream.Position+bytes.Length>1024L*1024*1024)throw new IOException("写入范围无效");u.Stream.Write(bytes,0,bytes.Length);return new{written=bytes.Length};
        }
        if(op=="seek") { Upload u=GetUpload(d);long offset=Num(d,"offset");if(offset<u.Minimum||offset>u.Stream.Length)throw new IOException("不能回写旧日志或跳过文件内容");u.Stream.Position=offset;return new{ok=true}; }
        if(op=="abort") { GetUpload(d);DisposeUpload(Str(d,"token"),true);return new{ok=true}; }
        if(op=="commit") {
            string token=Str(d,"token");Upload u=GetUpload(d);u.Stream.Flush(true);u.Stream.Dispose();NoLink(u.Target);NoLink(Path.GetDirectoryName(u.Target));
            // Atomic same-directory replacement: old file survives a failed write.
            if(File.Exists(u.Target))File.Replace(u.Temp,u.Target,null);else File.Move(u.Temp,u.Target);
            Uploads.Remove(token);return new{ok=true};
        }
        if(op=="open") {
            if(parts.Length>1||!Directory.Exists(path))throw Missing(path);
            Process.Start(new ProcessStartInfo{FileName=path,UseShellExecute=true});return new{ok=true,path=path};
        }
        throw new IOException("不支持的日志操作");
    }
    static byte[] ReadFrame(Stream input) { byte[] size=new byte[4];int n=input.Read(size,0,4);if(n==0)return null;while(n<4){int next=input.Read(size,n,4-n);if(next==0)throw new IOException("消息头不完整");n+=next;}int length=BitConverter.ToInt32(size,0);if(length<1||length>FrameLimit)throw new IOException("消息长度无效");byte[] bytes=new byte[length];n=0;while(n<length){int next=input.Read(bytes,n,length-n);if(next==0)throw new IOException("消息内容不完整");n+=next;}return bytes; }
    static bool Authorized(string[] args) { if(args.Length<1||!Regex.IsMatch(args[0],@"^chrome-extension://[a-p]{32}/$"))return false;string config=Path.Combine(Tool,"com.rapido.review.logs.json");if(!File.Exists(config))return false;var manifest=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(config,Utf8));object allowed;if(!manifest.TryGetValue("allowed_origins",out allowed)||!(allowed is IEnumerable))return false;foreach(object origin in (IEnumerable)allowed)if(args[0]==origin as string)return true;return false; }
    public static int Main(string[] args) {
        try {
            if(!Authorized(args)){Console.Error.WriteLine("未授权的插件来源或日志组件尚未配置");return 2;}
            var input=Console.OpenStandardInput();var output=Console.OpenStandardOutput();byte[] bytes;
            while((bytes=ReadFrame(input))!=null){object id=null;object response;
                try{var request=Json.Deserialize<Dictionary<string,object>>(Utf8.GetString(bytes));request.TryGetValue("id",out id);response=new{id=id,result=Handle(request)};}
                catch(Exception error){response=new{id=id,error=error.Message,name=error is FileNotFoundException?"NotFoundError":"NativeLogError"};}
                byte[] payload=Utf8.GetBytes(Json.Serialize(response));if(payload.Length>FrameLimit)throw new IOException("日志响应过大");output.Write(BitConverter.GetBytes(payload.Length),0,4);output.Write(payload,0,payload.Length);output.Flush();
            }
            return 0;
        } catch(Exception error){Console.Error.WriteLine(error.Message);return 1;}
        finally{foreach(string token in Uploads.Keys.ToArray())try{DisposeUpload(token,true);}catch{} }
    }
}
