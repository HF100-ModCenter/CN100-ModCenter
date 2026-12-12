using System.Buffers.Binary;
using System.Runtime.InteropServices;

// Decode to pixels and paint onto a fresh opaque bitmap. No source metadata is copied.
static unsafe class Images
{
    const string Dll="gdiplus.dll";
    [DllImport(Dll)] static extern int GdiplusStartup(out nint token, int* config, nint output);
    [DllImport(Dll)] static extern void GdiplusShutdown(nint token);
    [DllImport(Dll)] static extern int GdipLoadImageFromStream(nint stream,out nint image);
    [DllImport(Dll)] static extern int GdipDisposeImage(nint image);
    [DllImport(Dll)] static extern int GdipGetImageWidth(nint image,out uint w);
    [DllImport(Dll)] static extern int GdipGetImageHeight(nint image,out uint h);
    [DllImport(Dll)] static extern int GdipCreateBitmapFromScan0(int w,int h,int stride,int format,nint scan,out nint image);
    [DllImport(Dll)] static extern int GdipGetImageGraphicsContext(nint image,out nint graphics);
    [DllImport(Dll)] static extern int GdipDeleteGraphics(nint graphics);
    [DllImport(Dll)] static extern int GdipSetInterpolationMode(nint graphics,int mode);
    [DllImport(Dll)] static extern int GdipGraphicsClear(nint graphics,uint color);
    [DllImport(Dll)] static extern int GdipDrawImageRectI(nint graphics,nint image,int x,int y,int w,int h);
    [DllImport(Dll)] static extern int GdipSaveImageToStream(nint image,nint stream,ref Guid format,nint options);
    [DllImport("shlwapi.dll")] static extern nint SHCreateMemStream(byte[]? data,uint size);

    static void Check(int error)
    {
        if (error!=0) throw new InputError("预览图损坏或不支持。请选择静态 PNG 或 JPEG。");
    }

    static void Validate(byte[] data,string ext)
    {
        var bytes=data.AsSpan();
        ReadOnlySpan<byte> png=[137,80,78,71,13,10,26,10];
        if (ext==".png" && bytes.StartsWith(png) && data.Length>=33)
        {
            int p=8;
            while(p<=bytes.Length-12)
            {
                uint length=BinaryPrimitives.ReadUInt32BigEndian(bytes[p..]);
                var type=bytes.Slice(p+4,4);
                if (length>bytes.Length-p-12 || type.SequenceEqual("acTL"u8) ||
                    type.SequenceEqual("fcTL"u8) || type.SequenceEqual("fdAT"u8)) break;
                p+=(int)length+12;
                if (type.SequenceEqual("IEND"u8) && p==bytes.Length && length==0) return;
            }
        }
        if ((ext==".jpg" || ext==".jpeg") && bytes.Length>=4 &&
            bytes[0]==255 && bytes[1]==216 && bytes[2]==255 &&
            bytes[^2]==255 && bytes[^1]==217 && bytes.IndexOf("MPF\0"u8)<0)
        {
            // JPEG APP segments may contain a thumbnail. Reject later images after the first scan.
            int p=2;
            while (p<bytes.Length-4 && bytes[p++]==255)
            {
                byte marker=bytes[p++];
                if (marker==218)
                {
                    for (int j=p;j<bytes.Length-2;j++)
                        if (bytes[j]==255 && bytes[j+1] is 216 or 217) Check(1);
                    return;
                }
                int n=BinaryPrimitives.ReadUInt16BigEndian(bytes[p..]);
                if (n<2) break;
                p+=n;
            }
        }
        throw new InputError("仅支持扩展名与内容一致的静态 JPEG、PNG。");
    }

    public static byte[] Sanitize(string path)
    {
        using var file=File.OpenRead(path);
        if (file.Length is <1 or >33554432) throw new InputError("预览图源文件须在 32 MiB 以内。");
        byte[] data=new byte[file.Length];
        file.ReadExactly(data);
        Validate(data,Path.GetExtension(path).ToLowerInvariant());
        int* config=stackalloc int[6] {1,0,0,0,0,0};
        Check(GdiplusStartup(out var token,config,0));
        nint input=0, output=0, image=0, bitmap=0, graphics=0;
        try
        {
            input=SHCreateMemStream(data,(uint)data.Length);
            output=SHCreateMemStream(null,0);
            if(input==0 || output==0) throw new OutOfMemoryException();
            Check(GdipLoadImageFromStream(input,out image));
            Check(GdipGetImageWidth(image,out var w));
            Check(GdipGetImageHeight(image,out var h));
            if (w==0 || h==0 || (long)w*h>64000000) throw new InputError("预览图尺寸异常或超过 6400 万像素。");
            double scale=Math.Min(1,1920d/Math.Max(w,h));
            int x=Math.Max(1,(int)(w*scale)), y=Math.Max(1,(int)(h*scale));
            Check(GdipCreateBitmapFromScan0(x,y,0,0x21808,0,out bitmap));
            Check(GdipGetImageGraphicsContext(bitmap,out graphics));
            Check(GdipGraphicsClear(graphics,0xffffffff));
            Check(GdipSetInterpolationMode(graphics,7));
            Check(GdipDrawImageRectI(graphics,image,0,0,x,y));
            GdipDeleteGraphics(graphics);
            graphics=0;
            Guid jpeg=new("557cf401-1a04-11d3-9a73-0000f81ef32e");
            Check(GdipSaveImageToStream(bitmap,output,ref jpeg,0));
            var methods=*(nint**)output;
            var seek=(delegate* unmanaged[Stdcall]<nint,long,int,long*,int>)methods[5];
            var read=(delegate* unmanaged[Stdcall]<nint,byte*,int,int*,int>)methods[3];
            long size;
            Check(seek(output,0,2,&size));
            if (size is <=0 or >4194304) throw new InputError("转码后图片超过 4 MiB，请缩小后重试。");
            Check(seek(output,0,0,null));
            byte[] encoded=new byte[size];
            int count;
            fixed (byte* ptr=encoded) Check(read(output,ptr,encoded.Length,&count));
            if(count!=encoded.Length) Check(1);
            return encoded;
        }
        finally
        {
            if(graphics!=0) GdipDeleteGraphics(graphics);
            if(bitmap!=0) GdipDisposeImage(bitmap);
            if(image!=0) GdipDisposeImage(image);
            if(input!=0) Marshal.Release(input);
            if(output!=0) Marshal.Release(output);
            GdiplusShutdown(token);
        }
    }
}
