// Private local photo storage for the single-process native preview.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, realpath, open, statfs } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
export const MAX_UPLOAD_BYTES=10*1024*1024;
const MAX_SAVED_BYTES=4*1024*1024;
export const photoKeyPattern=/^native-photo\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jpg$/;
export class PhotoError extends Error {
    constructor(readonly status:number,message:string){super(message);}
}
function signature(bytes:Buffer) {
    if(bytes.length<12)return false;
    return (bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)
        || bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
        || (bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')
        || bytes.toString('ascii',4,8)==='ftyp';
}
export function createPhotoStore(directory:string) {
    if(!isAbsolute(directory))throw new Error('Photo directory must be absolute');
    let root:Promise<string>|undefined;
    const location=()=>root??=(async()=>{
        await mkdir(directory,{recursive:true,mode:0o700});
        const st=await lstat(directory);
        if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0)throw new Error('Photo directory must be a private, non-symlink directory');
        return realpath(directory);
    })();
    async function pathFor(key:string) {
        const match=photoKeyPattern.exec(key);
        if(!match)throw new PhotoError(404,'Photo not found');
        return join(await location(),match[1]+'.jpg');
    }
    async function normalize(bytes:Buffer) {
        if(bytes.length>MAX_UPLOAD_BYTES)throw new PhotoError(413,'Choose a photo smaller than 10 MB');
        if(!signature(bytes))throw new PhotoError(415,'Choose a JPEG, PNG, WebP or compatible HEIF photo');
        try {
            const {default:sharp}=await import('sharp');
            // Keep one native decode thread and avoid retaining the image cache.
            sharp.concurrency(1);sharp.cache(false);
            const image=sharp(bytes,{limitInputPixels:25_000_000,failOn:'error',pages:1});
            const metadata=await image.metadata();
            if(!['jpeg','png','webp','heif'].includes(metadata.format??'')||(metadata.pages??1)>1)throw new Error();
            const jpeg=await image.rotate().resize({width:1920,height:1920,fit:'inside',withoutEnlargement:true})
                .flatten({background:'#ffffff'}).jpeg({quality:82}).toBuffer();
            if(jpeg.length>MAX_SAVED_BYTES)throw new Error();
            // No keepMetadata/withMetadata: output strips EXIF, GPS and other input metadata.
            return jpeg;
        } catch(e) {
            throw new PhotoError(415,'This image could not be converted. Use a JPEG or PNG under 25 megapixels.');
        }
    }
    async function save(jpeg:Buffer) {
        if(jpeg.length>MAX_SAVED_BYTES)throw new PhotoError(413,'Converted photo is too large');
        const key='native-photo/'+randomUUID()+'.jpg';
        const free=await statfs(await location());
        if(free.bavail*free.bsize<32*1024*1024+jpeg.length)throw new PhotoError(507,'Photo storage is almost full');
        const f=await open(await pathFor(key),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
        try {await f.writeFile(jpeg);await f.sync();} finally {await f.close();}
        return key;
    }
    async function read(key:string) {
        let handle;
        try {
            handle=await open(await pathFor(key),constants.O_RDONLY|constants.O_NOFOLLOW);
            const st=await handle.stat();
            if(!st.isFile()||st.size>MAX_SAVED_BYTES)throw new Error();
            return await handle.readFile();
        } catch {throw new PhotoError(404,'Photo not found');}
        finally{await handle?.close();}
    }
    return {normalize,save,read};
}
