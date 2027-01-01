/** Real obrc/obrar images, real ZCP3 commands, disposable in-memory ZKABI2 files. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {guestCommands} from './gnu-zbin.mjs';
import {wireStatus} from './gnu-vfs.mjs';
import {bundle,repo} from './zcp3-migration-fixture.mjs';

const dir=fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP||os.tmpdir(),'zbin-file-tools-'));
const formats=JSON.parse(fs.readFileSync(path.join(repo,'Documents/Protocol/Software/formats.json'))).formats;
const suffix=process.platform==='win32'?'.exe':'';
const obrc=path.resolve(process.env.OBRC??path.join(repo,'Compiler/ObrCompiler','obrc'+suffix));
const obrar=path.resolve(process.env.OBRAR??path.join(path.dirname(obrc),'obrar'+suffix));
const flags=['Compiler/ObrCompiler/lib','ZerOS-PRO/Hardware/Memory','ZerOS-PRO/Hardware/Motherboard',
  'ZerOS-PRO/Resource/Bin','ZerOS-PRO/Resource/Bin/lib'].flatMap(p=>['-I',path.join(repo,p)]);
const exec=(tool,args)=>execFileSync(tool,args,{cwd:dir,windowsHide:true,timeout:90000});
const read=name=>fs.readFileSync(path.join(dir,name));
const make=(name,file,...opts)=>{exec(obrc,[file,...flags,...opts,'-o',name]);return read(name)};
const change=(src,at,value,width=8)=>{const b=Buffer.from(src);if(width===2)b.writeUInt16LE(value,at);else b.writeBigUInt64LE(BigInt.asUintN(64,BigInt(value)),at);return b};
const tree=r=>new Map(r.tree.map(([k,v])=>[k,v.bytes.subarray(0,v.size)]));
let runs=0;
try {
  const guest=await guestCommands(dir);
  const {ZerOS}=await bundle('export {ZerOS} from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinImage"');
  const {parseZbin}=ZerOS.Hardware.Cpu;
  function run(name,args,options={},expected=0){
    const r=guest(name,args,options);runs++;
    assert.deepEqual(r.protocolErrors,[]);
    assert.equal(r.status,expected,`${name} ${args.join(' ')}: ${r.stderr.toString().slice(0,200)}`);
    return r;
  }
  function checkFile(bytes,expected,options={}) {
    const r=run('file',['-b'],{stdin:bytes,...options});assert.equal(r.stdout.toString(),expected+'\n');
  }
  const echo=make('echo',path.join(repo,'ZerOS-PRO/Resource/Bin/echo.obr'));
  const lib=make('print.zdll',path.join(repo,'Compiler/ObrCompiler/lib/obr/sys/print.obr'),'-shared','--module-name','obr.sys.print');
  fs.writeFileSync(path.join(dir,'unit.obr'),'export deRfun exportedValue(): long { return 42L; }\ndeRfun main(): int { return 0; }\n');
  const driver=make('task.zo','unit.obr','-driver');
  const obj=make('unit.zlo','unit.obr','-c');
  exec(obrar,['r','members.zla','unit.zlo']);
  const archive=read('members.zla');
  const images=[echo,lib,driver,obj,archive];
  for(const row of formats){
    const bytes=images[row.kindCode-1];assert.equal(parseZbin(bytes).kind,row.kindCode);
    const name=row.kindCode===1?'echo':'misleading.txt';
    const files={[name]:bytes};
    assert.equal(run('file',[name],{files}).stdout.toString(),`${name}: ${row.fileLabel}\n`);
    assert.equal(run('file',['--brief','--mime',name],{files}).stdout.toString(),row.mime+'\n');
    checkFile(bytes,row.fileLabel,{stdinChunk:row.kindCode===4?3:16381});
    checkFile(Buffer.from(row.fixtureHex,'hex'),'data'); // declared fileBytes exceeds this isolated header
  }
  checkFile(Buffer.from('ZBIN'),'data');checkFile(Buffer.alloc(0),'empty');checkFile(Buffer.from('plain\n'),'ASCII text');
  const cut=Buffer.alloc(262143,65);
  checkFile(Buffer.concat([cut,Buffer.from('中🚀')]),'UTF-8 text');
  checkFile(Buffer.concat([cut,Buffer.from([0xe4,0xb8])]),'data');
  checkFile(Buffer.concat([cut,Buffer.from([0xff])]),'data');
  assert.equal(run('file',['-b','-'],{stdin:obj,stdinChunk:1}).stdout.toString(),formats[3].fileLabel+'\n');
  assert.equal(run('file',['-d','-b','d','e','plain.zbin'],{dirs:['d'],files:{e:'','plain.zbin':'abc'}}).stdout.toString(),'directory\nempty\ndata\n');
  assert.equal(run('file',['-F','|','plain.zbin'],{files:{'plain.zbin':'abc'}}).stdout.toString(),'plain.zbin|ASCII text\n');
  assert.match(run('file',['-b'],{stdin:echo,readErrorAt:64,stdinChunk:64},1).stderr.toString(),/read error/);
  assert.equal(run('file',['-b','-f','names'],{files:{names:'plain\ne\n',plain:'abc',e:echo}}).stdout.toString(),`ASCII text\n${formats[0].fileLabel}\n`);
  assert.equal(run('file',['-b','a'],{files:{a:'hello 中文\n'},readLimit:1}).stdout.toString(),'UTF-8 text\n');
  assert.equal(run('file',['-b','missing','e'],{files:{e:echo}},1).stdout.toString(),formats[0].fileLabel+'\n');
  console.log('file: five formats.json labels and MIME types, real files, short reads, stdin and split UTF-8 passed');

  const bad=[echo.subarray(0,63),echo.subarray(0,-1),Buffer.concat([echo,Buffer.alloc(1)]),
    change(echo,4,2,2),change(echo,6,0,2),change(echo,6,6,2),change(echo,8,-1),change(echo,16,1),
    change(echo,16,echo.readBigUInt64LE(80)),change(echo,24,65),change(echo,32,0),change(echo,32,-1),
    change(echo,40,0),change(echo,40,17),change(echo,48,1),change(echo,56,1),change(lib,16,16),change(obj,40,16),
    change(echo,64,2),change(echo,72,64),change(echo,80,-1),change(echo,96,3),change(echo,104,7),change(archive,64,1)];
  for(const magic of ['ZPB1','ZNB1','ZLO1','ZLA1','ZZAP']){
    const old=Buffer.from(echo);old.write(magic);bad.push(old);
  }
  for(const [i,bytes] of bad.entries()){
    const files={input:bytes,'input.debug':'debug','input.zap':'source',dest:'old','dest.debug':'keep'};
    checkFile(bytes,'data');
    const nm=run('nm',['input'],{files},1);assert.equal(nm.stdout.length,0);assert.match(nm.stderr.toString(),/file format not recognized/);
    for(const args of [['input'],['-o','dest','input']]){
      const r=run('strip',args,{files},1);assert.match(r.stderr.toString(),/file format not recognized/);
      assert.ok(!r.calls.some(c=>[10,17,35,110].includes(c.op)||(c.op===8&&c.fd!==2)),`mutation on bad image ${i}`);
      for(const [name,body] of Object.entries(files))assert.deepEqual(tree(r).get('/'+name),Buffer.from(body));
    }
  }
  console.log(`rejected ${bad.length} invalid/retired inputs without output or sidecar changes`);

  const mark=s=>s.binding===2?'U':(s.binding===0?'trd':'TRD')[s.sectionType-1];
  for(const [name,bytes] of [['echo',echo],['print.zdll',lib],['file',read('file.zbin')],['strip',read('strip.zbin')],['nm',read('nm.zbin')]]) {
    const {symbols}=parseZbin(bytes);assert.ok(symbols.length>0);
    const result=run('nm',['-p','-P','-A','-t','d',name],{files:{[name]:bytes}});
    assert.equal(result.stdout.toString(),symbols.map(s=>`${name}: ${s.name} ${mark(s)} ${s.offset} ${s.size}\n`).join(''),name);
    console.log(`nm: ${name} ${symbols.length} symbols match ZbinImage`);
  }
  const syms=parseZbin(echo).symbols;
  for(const [args,select,base,byVal,reverse] of [
    [['-g','-x'],s=>s.binding===1,16], [['-u'],s=>s.binding===2,10], [['-e','-o','-r'],s=>s.binding!==0,8,false,true],
    [['-f','-n'],()=>true,10,true], [['-v','-t','o','-r'],()=>true,8,true,true], [['-P','-g','--'],s=>s.binding===1,16],
  ]){
    const expect=syms.filter(select).sort((a,b)=>byVal&&a.offset!==b.offset?Number(a.offset-b.offset):a.name<b.name?-1:a.name>b.name?1:0);
    if(reverse)expect.reverse();
    const lines=expect.map(s=>args.includes('-P')?`${s.name} ${mark(s)} ${s.offset.toString(base)} ${s.size.toString(base)}\n`:`${s.offset.toString(base)} ${mark(s)} ${s.name}\n`);
    assert.equal(run('nm',[...args,'e'],{files:{e:echo}}).stdout.toString(),lines.join(''));
  }
  const sym=Number(echo.readBigUInt64LE(64+4*48+8));
  for(const invalid of [change(echo,sym,1),change(echo,sym+8,99),change(echo,sym+16,-1),change(echo,sym+24,0),change(echo,sym+32,3),change(echo,sym+40,1)]){
    assert.equal(run('nm',['e'],{files:{e:invalid}},1).stdout.length,0);
  }
  // A real image with enough public definitions to exceed the former count
  // limit. Large code padding is represented by a valid aligned gap before CODE.
  fs.writeFileSync(path.join(dir,'many.obr'),Array.from({length:520},(_,i)=>`export deRfun name${i}(): long { return ${i}L; }`).join('\n')+'\ndeRfun main(): int { return 0; }\n');
  const many=make('many','many.obr');
  const codeAt=Number(many.readBigUInt64LE(72));
  const padded=Buffer.concat([many.subarray(0,codeAt),Buffer.alloc(524288),many.subarray(codeAt)]);
  padded.writeBigUInt64LE(BigInt(padded.length),8);
  for(let i=0;i<Number(many.readBigUInt64LE(32));i++)padded.writeBigUInt64LE(many.readBigUInt64LE(72+i*48)+524288n,72+i*48);
  const exported=parseZbin(padded).symbols.filter(s=>s.binding===1);
  assert.ok(exported.length>512);
  const wide=run('nm',['-p','-g','many'],{files:{many:padded}});
  assert.equal(wide.stdout.toString(),exported.map(s=>`${s.offset} ${mark(s)} ${s.name}\n`).join(''));
  console.log(`nm: ${padded.length} bytes, ${exported.length} exported symbols, no truncation`);
  function member(name,body){return Buffer.concat([Buffer.from((name+'/').padEnd(16)+' '.repeat(32)+String(body.length).padEnd(10)+'`\n'),body,body.length%2?Buffer.from('\n'):Buffer.alloc(0)])}
  const ar=Buffer.concat([Buffer.from('!<arch>\n'),member('text',Buffer.from('abc')),member('unit',obj)]);
  assert.match(run('nm',['a'],{files:{a:ar}}).stdout.toString(),/a\[text\]:\nno symbols\na\[unit\]:\n[\s\S]* T exportedValue/);
  assert.match(run('nm',['-A','a'],{files:{a:archive}}).stdout.toString(),/a\[unit.zlo\]: \d+ T exportedValue/);
  for(const bytes of [ar.subarray(0,-1),Buffer.from('!<other>\n')])run('nm',['a'],{files:{a:bytes}},1);
  for(const args of [[],['-z'],['-t'],['-t','?'],['absent']])run('nm',args,{},1);

  const files={e:echo,'e.zap':'input source','e.debug':'metadata','x.zap':'copy source','x.debug':'old'};
  const stripped=run('strip',['-v','-S','e'],{files});
  assert.equal(stripped.stdout.toString(),'strip: removed e.debug\n');
  assert.deepEqual(stripped.calls.filter(c=>c.op===110).map(c=>[c.path,c.flags]),[['e.debug',13]]);
  assert.deepEqual(tree(stripped).get('/e'),echo);assert.equal(tree(stripped).get('/e.zap').toString(),'input source');assert.ok(!tree(stripped).has('/e.debug'));
  const copy=run('strip',['--verbose','--output','x','e'],{files,readLimit:8191,writeLimit:7001});
  assert.deepEqual(tree(copy).get('/x'),echo);assert.ok(!tree(copy).has('/x.debug'));assert.equal(tree(copy).get('/e.debug').toString(),'metadata');
  assert.equal(tree(copy).get('/x.zap').toString(),'copy source');
  const zap=run('strip',['-o','e.zap','e'],{files},1);
  assert.equal(tree(zap).get('/e.zap').toString(),'input source');
  const text=run('strip',['source.zap'],{files:{'source.zap':'assembly','source.zap.debug':'debug'}},1);
  assert.equal(tree(text).get('/source.zap.debug').toString(),'debug');
  const plain=run('strip',['-d','--','e'],{files:{e:obj,'e.debug':'obj'}});
  assert.deepEqual(tree(plain).get('/e'),obj);assert.ok(!tree(plain).has('/e.debug'));
  const noSide=run('strip',['-g','e'],{files:{e:lib,'e.zap':'keep'}});assert.match(noSide.stderr.toString(),/nothing to strip/);
  assert.equal(tree(noSide).get('/e.zap').toString(),'keep');
  const directory=run('strip',['e'],{files:{e:echo},dirs:['e.debug']},1);assert.equal(tree(directory).has('/e.debug'),true);
  const linked=run('strip',['e'],{files:{e:echo,keep:'original'},links:{'e.debug':'keep'}},1);
  assert.equal(tree(linked).get('/keep').toString(),'original');assert.ok(tree(linked).has('/e.debug'));
  const same=run('strip',['-o','e','e'],{files});assert.deepEqual(tree(same).get('/e'),echo);assert.ok(!tree(same).has('/e.debug'));
  const sideAlias=run('strip',['e'],{files:{e:echo},hardlinks:{'e.debug':'e'}},1);assert.deepEqual(tree(sideAlias).get('/e.debug'),echo);
  const replaced=run('strip',['e'],{files,replaceBeforeRemoveChecked:{'/e.debug':{saved:'/saved',data:'new'}}},1);
  assert.equal(tree(replaced).get('/e.debug').toString(),'new');
  const denied=run('strip',['e'],{files,pathErrors:{removeChecked:{'/e.debug':wireStatus.access}}},1);assert.ok(tree(denied).has('/e.debug'));
  const alias=run('strip',['-o','x','e'],{files,hardlinks:{x:'e'}},1);assert.deepEqual(tree(alias).get('/e'),echo);assert.ok(tree(alias).has('/x.debug'));
  const original=run('strip',['-o','e','e.debug'],{files:{'e.debug':echo}},1);assert.deepEqual(tree(original).get('/e.debug'),echo);
  for(const args of [[],['-o'],['-o','x','e','e'],['--bad'],['absent'],['-o','missing/x','e']])run('strip',args,{files},1);
  for(const opts of [{readError:true},{writeError:true},{allocError:true}])assert.ok(tree(run('strip',['-o','x','e'],{files,...opts},1)).has('/x.debug'));
  console.log(`PASS: ${runs} ZCP3 command replays; ordinary ar, ZBIN archive, checked sidecars, aliases, replacement and I/O errors`);
}finally{fs.rmSync(dir,{recursive:true,force:true})}
