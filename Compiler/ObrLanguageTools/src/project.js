"use strict";

const path = require("node:path");
const { readFile } = require("node:fs/promises");
const { Source } = require("./scan");
const { analyze } = require("./model");

const fold = s => process.platform === "win32" ? s.toLowerCase() : s;
const key = file => fold(path.normalize(file));
const pieces = file => path.normalize(file).split(path.sep);
const unique = items => [...new Set(items)];

// 目录表只记路径，不打开文件。与 obrc 一样同时支持扁平名字与点分目录。
class Catalog {
  constructor(root, files, includes = []) {
    this.root = root;
    this.includes = includes;
    this.byBase = new Map();
    this.names = new Set();
    const roots = [...includes, path.join(root, "Compiler/ObrCompiler/lib"), root];
    for (const file of unique(files)) {
      const base = path.basename(file).replace(/\.mr$/i, "");
      const stem = fold(base);
      if (!this.byBase.has(stem)) this.byBase.set(stem, []);
      this.byBase.get(stem).push(file);
      const pos = file.replace(/\\/g, "/").lastIndexOf("/obr/");
      let name = base;
      if (pos !== -1) name = file.slice(pos + 1, -3).replace(/[\\/]/g, ".");
      else {
        for (const root of roots) {
          const rel = path.relative(root, file);
          if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
          if (root !== this.root || rel.split(path.sep).length <= 3) name = rel.slice(0, -3).split(path.sep).join(".");
          break;
        }
      }
      if (/^\w+(?:\.\w+)*$/.test(name)) this.names.add(name);
      if (!name.startsWith("obr.") && /^[a-zA-Z_]\w*$/.test(base)) this.names.add(base);
    }
  }

  resolve(file, name) {
    if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(name)) return undefined;
    const segments = name.split(".");
    const local = pieces(key(path.dirname(file)));
    const candidates = unique([...(this.byBase.get(fold(name)) || []), ...(this.byBase.get(fold(segments.at(-1))) || [])]);
    const results = [];
    for (const candidate of candidates) {
      const flat = fold(path.basename(candidate)) === fold(name + ".mr");
      if (!flat && !key(candidate).endsWith(path.sep + fold(segments.join(path.sep) + ".mr"))) continue;
      let dir = path.dirname(candidate);
      if (!flat) for (let i = 1; i < segments.length; i++) dir = path.dirname(dir);
      const dirs = pieces(key(dir));
      let common = 0;
      while (common < dirs.length && common < local.length && dirs[common] === local[common]) common++;
      const explicit = this.includes.findIndex(p => key(p) === key(dir));
      let rank = local.length + dirs.length - 2 * common;
      if (key(path.dirname(file)) === key(dir)) rank = -3;
      else if (explicit !== -1) rank = -2 + explicit / (this.includes.length + 1);
      else if (name.startsWith("obr.") && /ObrCompiler[\\/]lib$/i.test(dir)) rank = -1;
      results.push({ file: candidate, dir, rank });
    }
    results.sort((a, b) => a.rank - b.rank);
    if (results.length > 1 && results[0].rank === results[1].rank) return undefined;
    return results[0];
  }

  expand(name) {
    if (!name.endsWith(".*")) return [name];
    const prefix = name.slice(0, -1);
    return [...this.names].filter(s => s.startsWith(prefix) && !s.slice(prefix.length).includes(".")).sort();
  }
}

class Project {
  constructor(load = file => readFile(file, "utf8")) {
    this.load = load;
    this.catalogs = new Map();
    this.open = new Map();
    this.headers = new Map();
    this.graphs = new Map();
    this.generation = 0;
  }

  configure(root, files, includes) {
    this.catalogs.set(root, new Catalog(root, files, includes));
    this.graphs.clear();
    this.generation++;
  }
  refresh() {
    this.catalogs.clear();
    this.graphs.clear();
    this.headers.clear();
    this.generation++;
  }
  invalidate(file) {
    const id = key(file);
    this.headers.delete(id);
    this.graphs.delete(id);
    if (/\.mr$/i.test(file)) {
      for (const [other, graph] of this.graphs) {
        if (graph.dependencies.has(id)) this.graphs.delete(other);
      }
      this.generation++;
    }
  }
  set(file, text, version) {
    this.invalidate(file);
    this.open.set(key(file), new Source(file, text, version));
  }
  edit(file, changes, version) {
    const source = this.open.get(key(file));
    if (!source) return;
    source.edit(changes, version);
    if (/\.mr$/i.test(file)) this.invalidate(file);
  }
  close(file) {
    this.open.delete(key(file));
    this.invalidate(file);
  }
  async header(file) {
    const id = key(file);
    if (this.open.has(id)) return analyze(this.open.get(id));
    if (!this.headers.has(id)) {
      const pending = this.load(file).then(text => analyze(new Source(file, text))).catch(() => {
        if (this.headers.get(id) === pending) this.headers.delete(id);
        return undefined;
      });
      this.headers.set(id, pending);
    }
    return this.headers.get(id);
  }

  // 仅显式“转到实现”才打开函数体。头与实现同名是常见情况，清单还可以列出
  // 同目录的多个单元；不执行构建脚本，也不沿工作区提供的路径读取任意文件。
  async implementations(symbols) {
    const result = [];
    const candidates = new Set();
    const headers = new Set(symbols.filter(s => s.params && s.file && /\.mr$/i.test(s.file)).map(s => s.file));
    for (const s of symbols) if (s.implementation) result.push(s);
    for (const header of headers) {
      const dir = path.dirname(header);
      candidates.add(header.slice(0, -3) + ".obr");
      const manifest = await this.load(header.slice(0, -3) + ".manifest").catch(() => "");
      for (const line of manifest.split(/\r?\n/)) {
        const impl = /^\s*impl\s+([\w.-]+\.obr)\s*$/.exec(line);
        if (impl) candidates.add(path.join(dir, impl[1]));
      }
      for (const doc of this.open.values()) {
        if (/\.obr$/i.test(doc.file) && key(path.dirname(doc.file)) === key(dir)) candidates.add(doc.file);
      }
    }
    const signature = item => item.params.map(p => p.detail.replace(/\s+\w+$/, "").replace(/\s/g, "")).join(",");
    for (const file of candidates) {
      let source = this.open.get(key(file));
      if (!source) {
        const text = await this.load(file).catch(() => undefined);
        if (!text) continue;
        source = new Source(file, text);
      }
      for (const item of analyze(source).declarations) {
        if (item.implementation && symbols.some(s => s.params && s.full === item.full && signature(s) === signature(item))) {
          result.push(item);
        }
      }
    }
    return result;
  }

  async context(file, root) {
    const id = key(file);
    const model = analyze(this.open.get(id));
    const catalog = this.catalogs.get(root) || new Catalog(root, []);
    const imports = model.imports.map(i => i.name);
    const signature = JSON.stringify(imports);
    const cached = this.graphs.get(id);
    if (cached && cached.signature === signature && cached.catalog === catalog) return { ...cached, model };
    const generation = this.generation;
    const dependencies = new Set([id]);
    const dirs = new Set(catalog.includes);
    const modules = new Map();
    const missing = [];
    const headers = [];
    let queue = imports;
    // 头文件可传递导入，按层并发，先登记再读取以消解环和菱形依赖。
    while (queue.length) {
      const batch = [];
      for (const pattern of queue) {
        const names = catalog.expand(pattern);
        if (!names.length) missing.push(pattern);
        for (const name of names) {
          if (modules.has(name)) continue;
          const target = catalog.resolve(file, name);
          if (!target) { missing.push(name); continue; }
          dirs.add(target.dir);
          modules.set(name, target.file);
          if (dependencies.has(key(target.file))) continue;
          dependencies.add(key(target.file));
          batch.push(target.file);
        }
      }
      queue = [];
      const loaded = await Promise.all(batch.map(p => this.header(p)));
      for (const [i, header] of loaded.entries()) {
        if (!header) { missing.push(batch[i]); continue; }
        headers.push(header);
        for (const item of header.imports) queue.push(item.name);
      }
    }
    const graph = { signature, catalog, dependencies, headers, modules, missing, dirs: [...dirs] };
    if (generation === this.generation && this.open.get(id)?.model === model) this.graphs.set(id, graph);
    return { ...graph, model };
  }
}

module.exports = { Project, Catalog, key };
