import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import Database from "better-sqlite3";
import { createNotesStore } from "../server/notes-store.js";
import { createAuthenticatorStore } from '../server/authenticator.js';

const root = path.resolve(import.meta.dirname, "..");
async function dir(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nurossh-backup-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  return tmp;
}
async function run(file, args) {
  const p = spawn(file, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  p.stderr.on("data", (d) => (output += d));
  const [code] = await once(p, "exit");
  assert.equal(code, 0, output);
}
test('backup codec uses the protected key file owner inside its no-capabilities container', async (t) => {
  const tmp = await dir(t), key = path.join(tmp, 'master.key'), helper = path.join(tmp, 'codec.cjs');
  await fs.writeFile(key, 'a'.repeat(64) + '\n', { mode: 0o600 });
  await fs.chmod(key, 0o600);
  await fs.writeFile(helper, 'fixture-codec');
  const script = `source "$1/install.sh"; docker(){ printf '%s\\n' "$@"; }; run_backup_codec "$2" encrypt "$3"`;
  const output = execFileSync('bash', ['-c', script, '_', root, helper, key], { encoding: 'utf8' }).trim().split('\n');
  const stat = await fs.stat(key);
  assert.ok(output.includes('--cap-drop'));
  assert.ok(output.includes('ALL'));
  assert.equal(output[output.indexOf('--user') + 1], `${stat.uid}:${stat.gid}`);
  assert.ok(output.some(argument => argument.endsWith(':/run/backup-key:ro')));
});
test('migrated valid keys have broad permissions tightened before Docker while content and ownership stay intact', async t => {
  const tmp = await dir(t), key = path.join(tmp, 'master.key'), helper = path.join(tmp, 'codec.cjs');
  const value = 'A1'.repeat(32) + '\n';
  await fs.writeFile(key, value); await fs.writeFile(helper, 'fixture-codec');
  const script = 'source "$1/install.sh"; docker(){ printf "%s\\n" "$@"; }; run_backup_codec "$2" decrypt "$3"';
  for (const mode of [0o644, 0o640, 0o444, 0o600, 0o400]) {
    await fs.chmod(key, mode);
    const before = await fs.stat(key);
    const result = spawnSync('bash', ['-c', script, '_', root, helper, key], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const after = await fs.stat(key);
    assert.equal(after.mode & 0o777, mode & 0o077 ? 0o600 : mode);
    assert.equal(after.uid, before.uid); assert.equal(after.gid, before.gid);
    assert.equal(await fs.readFile(key, 'utf8'), value);
    assert.equal(result.stdout.includes(value.trim()), false);
    assert.equal(result.stderr.includes(value.trim()), false);
    assert.ok(result.stdout.includes(`${after.uid}:${after.gid}`));
    assert.equal(result.stderr.includes('权限已收紧'), Boolean(mode & 0o077));
  }
});
test('invalid key files fail before Docker even inside a guarded restore command and are never modified', async t => {
  const tmp = await dir(t), key = path.join(tmp, 'master.key'), helper = path.join(tmp, 'codec.cjs');
  await fs.writeFile(helper, 'fixture-codec');
  const script = 'source "$1/install.sh"; docker(){ printf "DOCKER_INVOKED"; }; run_backup_codec "$2" decrypt "$3" || exit 77';
  for (const content of ['', 'not-a-master-key', '<html>download failed</html>', 'a'.repeat(1025)]) {
    await fs.writeFile(key, content); await fs.chmod(key, 0o644);
    const result = spawnSync('bash', ['-c', script, '_', root, helper, key], { encoding: 'utf8' });
    assert.equal(result.status, 77);
    assert.match(result.stderr, /密钥.*无效/);
    assert.equal(result.stdout, '');
    assert.equal(await fs.readFile(key, 'utf8'), content);
    assert.equal((await fs.stat(key)).mode & 0o777, 0o644);
  }
  await fs.writeFile(key, 'a'.repeat(64)); await fs.chmod(key, 0o600);
  const link = path.join(tmp, 'link'); await fs.symlink(key, link);
  for (const file of [tmp, link, path.join(tmp, 'missing')]) {
    const result = spawnSync('bash', ['-c', script, '_', root, helper, file], { encoding: 'utf8' });
    assert.equal(result.status, 77); assert.equal(result.stdout, '');
  }
});
test("online snapshots recover committed WAL writes, independent notes and attachments", async (t) => {
  const tmp = await dir(t),
    data = path.join(tmp, "data");
  await fs.mkdir(data);
  const db = new Database(path.join(data, "custom.db"));
  db.pragma("journal_mode=WAL");
  db.pragma("wal_autocheckpoint=0");
  db.exec("CREATE TABLE app_kv(key TEXT PRIMARY KEY,value TEXT)");
  db.prepare("INSERT INTO app_kv VALUES(?,?)").run(
    "state",
    JSON.stringify({ servers: [{ name: "keep-me" }] }),
  );
  db.prepare("INSERT INTO app_kv VALUES(?,?)").run(
    "auth",
    JSON.stringify({ configured: false }),
  );
  const authenticatorSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  // This fixture's mock codec checks table preservation; encryption is covered
  // by the authenticator tests using AES-GCM and the real application API.
  const encode = value => ({ fixture: Buffer.from(value).toString('base64') });
  const decode = value => Buffer.from(value.fixture, 'base64').toString('utf8');
  const authenticators = createAuthenticatorStore(db, encode, decode);
  authenticators.save({ issuer: 'backup', account: 'test', secret: authenticatorSecret });
  const notes = new Database(path.join(data, "notes.db"));
  const store = createNotesStore(notes);
  const doc = store.create({
    title: "恢复测试",
    body: "<p>笔记不能丢</p>",
  }).document;
  await fs.mkdir(path.join(data, "note-attachments"));
  await fs.writeFile(
    path.join(data, "note-attachments", "fixture.txt"),
    "attachment",
  );
  const snapshot = path.join(data, ".backup-test");
  await run(process.execPath, [
    "server/storage-backup.js",
    data,
    snapshot,
    path.join(data, "custom.db"),
  ]);
  const saved = new Database(path.join(snapshot, "custom.db"));
  assert.equal(
    JSON.parse(
      saved.prepare("SELECT value FROM app_kv WHERE key='state'").get().value,
    ).servers[0].name,
    "keep-me",
  );
  assert.equal(saved.pragma("quick_check", { simple: true }), "ok");
  const savedAuthenticator = saved.prepare('SELECT secret_enc FROM authenticator_accounts').get();
  assert.equal(decode(JSON.parse(savedAuthenticator.secret_enc)), authenticatorSecret);
  saved.close();
  const savedNotes = new Database(path.join(snapshot, "notes.db"));
  assert.equal(
    savedNotes.prepare("SELECT body FROM documents WHERE id=?").get(doc.id)
      .body,
    "<p>笔记不能丢</p>",
  );
  savedNotes.close();
  assert.equal(
    await fs.readFile(
      path.join(snapshot, "note-attachments", "fixture.txt"),
      "utf8",
    ),
    "attachment",
  );
  notes.close();
  db.close();
  const stage = path.join(tmp, "stage");
  await fs.mkdir(path.join(stage, "app/server"), { recursive: true });
  await fs.rename(snapshot, path.join(stage, "data"));
  await fs.writeFile(path.join(stage, "app/package.json"), "{}");
  await fs.writeFile(path.join(stage, "app/server/index.js"), "// fixture");
  await fs.writeFile(
    path.join(stage, ".env"),
    "SQLITE_DB_PATH=/app/data/custom.db\n",
  );
  await fs.writeFile(path.join(stage, "docker-compose.yml"), "services: {}");
  await run("python3", ["server/backup-archive.py", "manifest", stage]);
  const archive = path.join(tmp, "backup.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
  const extracted = path.join(tmp, "extracted");
  await run("python3", [
    "server/backup-archive.py",
    "extract",
    archive,
    extracted,
  ]);
  assert.equal(
    await fs.readFile(
      path.join(extracted, "data/note-attachments/fixture.txt"),
      "utf8",
    ),
    "attachment",
  );
  await fs.writeFile(path.join(stage, "app/package.json"), "tampered");
  execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
  assert.throws(
    () =>
      execFileSync(
        "python3",
        ["server/backup-archive.py", "extract", archive, path.join(tmp, "bad")],
        { cwd: root, stdio: "pipe" },
      ),
    /备份校验失败/,
  );
});
test("restore rejects traversal and symlink archive members before writing outside staging", async (t) => {
  const tmp = await dir(t);
  const script =
    "import tarfile,io,sys\np=sys.argv[1]\nwith tarfile.open(p,'w:gz') as t:\n i=tarfile.TarInfo('../escape');i.size=1;t.addfile(i,io.BytesIO(b'x'))\n";
  execFileSync("python3", ["-c", script, path.join(tmp, "bad.tar.gz")]);
  assert.throws(
    () =>
      execFileSync(
        "python3",
        [
          "server/backup-archive.py",
          "extract",
          path.join(tmp, "bad.tar.gz"),
          path.join(tmp, "out"),
        ],
        { cwd: root, stdio: "pipe" },
      ),
    /不安全路径/,
  );
  await assert.rejects(fs.stat(path.join(tmp, "escape")));
  const links =
    "import tarfile,sys\nwith tarfile.open(sys.argv[1],'w:gz') as t:\n i=tarfile.TarInfo('data/link');i.type=tarfile.SYMTYPE;i.linkname='/etc';t.addfile(i)\n";
  execFileSync("python3", ["-c", links, path.join(tmp, "links.tar.gz")]);
  assert.throws(
    () =>
      execFileSync(
        "python3",
        [
          "server/backup-archive.py",
          "extract",
          path.join(tmp, "links.tar.gz"),
          path.join(tmp, "out2"),
        ],
        { cwd: root, stdio: "pipe" },
      ),
    /链接或特殊文件/,
  );
});
test("backup rotation keeps three completed archives and never removes unrelated files", async (t) => {
  const tmp = await dir(t);
  const names = Array.from({ length: 5 }, (_, i) => `nurossh_backup_2026092${i}_120000${i % 2 ? '_Ab1234' : ''}.tar.gz${i % 2 ? '.enc' : ''}`);
  for (const [i, name] of names.entries()) {
    await fs.writeFile(path.join(tmp, name), 'completed archive fixture');
    await fs.utimes(path.join(tmp, name), 100 + i, 100 + i);
  }
  const untouched = ['manual.tar.gz', `${names[4]}.partial`, '.backup.lock'];
  for (const name of untouched) await fs.writeFile(path.join(tmp, name), 'keep');
  await fs.mkdir(path.join(tmp, 'nurossh_backup_20000101_000000.tar.gz'));
  await fs.symlink(path.join(tmp, 'manual.tar.gz'), path.join(tmp, 'nurossh_backup_20000102_000000.tar.gz'));
  const missing = 'nurossh_backup_20260925_120000_missing.tar.gz';
  assert.throws(() => execFileSync('python3', ['server/backup-archive.py', 'prune', tmp, missing], { cwd: root, stdio: 'pipe' }));
  for (const name of names) await fs.access(path.join(tmp, name));
  // A clock rollback must not delete the snapshot just created.
  await run('python3', ['server/backup-archive.py', 'prune', tmp, names[0]]);
  for (const name of [names[0], names[3], names[4], ...untouched]) await fs.access(path.join(tmp, name));
  for (const name of [names[1], names[2]]) await assert.rejects(fs.access(path.join(tmp, name)));
  assert.equal((await fs.lstat(path.join(tmp, 'nurossh_backup_20000102_000000.tar.gz'))).isSymbolicLink(), true);
});

test("upgrade environment completion preserves custom settings, quoted values and missing final newline", async (t) => {
  const tmp = await dir(t);
  await fs.writeFile(
    path.join(tmp, ".env"),
    'PORT=45678\nSQLITE_DB_PATH=/app/data/custom.db\nALLOWED_ORIGINS="https://example.test"',
  );
  execFileSync(
    "bash",
    [
      "-c",
      'source "$1"; ensure_runtime_env_file "$2"',
      "test",
      path.join(root, "install.sh"),
      tmp,
    ],
    { cwd: root, stdio: "pipe" },
  );
  const env = await fs.readFile(path.join(tmp, ".env"), "utf8");
  assert.match(env, /PORT=45678/);
  assert.match(env, /SQLITE_DB_PATH=\/app\/data\/custom.db/);
  assert.match(env, /ALLOWED_ORIGINS="https:\/\/example.test"\n/);
  assert.match(env, /HOST=0.0.0.0/);
  assert.match(env, /NODE_ENV=production/);
});

test('management script creates a restorable archive and rolls back a failed restore without losing current data',async t=>{
  const tmp=await dir(t),deployment=path.join(tmp,'deployment'),target=path.join(tmp,'restored');
  await fs.mkdir(path.join(deployment,'app/server'),{recursive:true});await fs.mkdir(path.join(deployment,'data'));
  const db=new Database(path.join(deployment,'data/custom.db'));db.exec('CREATE TABLE app_kv(key TEXT PRIMARY KEY,value TEXT)');db.prepare('INSERT INTO app_kv VALUES(?,?)').run('auth','{"configured":false}');db.prepare('INSERT INTO app_kv VALUES(?,?)').run('state','{"servers":[{"name":"old-server"}]}');db.close();
  await fs.writeFile(path.join(deployment,'.env'),'PORT=12345\nSQLITE_DB_PATH=/app/data/custom.db\nCUSTOM=preserve\n');await fs.writeFile(path.join(deployment,'docker-compose.yml'),'services: {}');await fs.writeFile(path.join(deployment,'manage.sh'),'#!/bin/bash\n');await fs.writeFile(path.join(deployment,'app/package.json'),'{}');await fs.writeFile(path.join(deployment,'app/server/index.js'),'// fixture');
  const helpers = ['storage-backup.js', 'backup-archive.py', 'backup-crypto.cjs'];
  for (const name of helpers) await fs.copyFile(path.join(root, 'server', name), path.join(deployment, 'app/server', name));
  const sourceBundle = path.join(tmp, 'nurows-fixture'), bundleArchive = path.join(tmp, 'source.tar.gz');
  await fs.cp(path.join(deployment, 'app'), sourceBundle, { recursive: true });
  await run('tar', ['-czf', bundleArchive, '-C', tmp, 'nurows-fixture']);
  const tempBundles = path.join(tmp, 'download-tmp');
  await fs.mkdir(tempBundles);
  const backupScript=`source "$1/install.sh"
    ensure_host_dependencies(){ :; }; require_docker(){ :; }; require_compose(){ :; }; require_cmd(){ command -v "$1" >/dev/null || [[ "$1" == flock ]]; }; flock(){ :; }
    get_workdir(){ printf '%s' "$fixture"; }
    compose_cmd(){
      case "$1" in
        ps) printf 'fixture' ;;
        exec)
          local dest
          dest="$(basename "$8")"
          (cd "$repo" && node --input-type=module - "$fixture/data" "$fixture/data/$dest" "$fixture/data/custom.db") ;;
        up) [[ "$command" == upgrade ]] ;;
        *) return 2 ;;
      esac
    }
    repo="$1"; fixture="$2"; source_archive="$3"; SCRIPT_DIR="$4"; command="$5"
    curl(){
      printf 'fixture download\\n' >&2
      [[ "$3" == -o ]] || return 2
      if [[ "$BACKUP_FIXTURE_FAILURE" == download ]]; then
        printf 'interrupted transfer' > "$4"
        return 18
      fi
      cp "$source_archive" "$4"
    }
    run_backup_codec(){
      if [[ "$BACKUP_FIXTURE_FAILURE" == encryption ]]; then
        printf 'incomplete archive'
        return 1
      fi
      node "$1" "$2" "$3"
    }
    clear(){ :; }
    if [[ "$command" == upgrade ]]; then
      sync_app_bundle(){ [[ -f "$1/server/backup-crypto.cjs" ]]; }
      ensure_runtime_env_file(){ :; }; ensure_data_permissions(){ :; }; ensure_storage_mount(){ :; }
      copy_manage_script(){ :; }; build_tg_browser(){ :; }; wait_service_ready(){ :; }; print_access_info(){ :; }
    fi
    dispatch_command "$command"`;
  const backup = (command, { input, failure = '' } = {}) => spawnSync('bash',
    ['-c', backupScript, 'test', root, deployment, bundleArchive, tmp, command], {
    cwd: tmp, env: { ...process.env, TMPDIR: tempBundles, BACKUP_FIXTURE_FAILURE: failure }, encoding: 'utf8', input
  });
  const local = backup('', { input: '5\n\n0\n' });
  assert.equal(local.status, 0, local.stderr);
  assert.doesNotMatch(local.stderr, /正在下载 NuroSSH|fixture download/);
  assert.match(local.stderr, /一致性备份已创建/);
  const archiveName = (await fs.readdir(path.join(deployment, 'backups'))).find(name => name.endsWith('.tar.gz.enc'));
  assert.ok(archiveName);
  const archive = path.join(deployment, 'backups', archiveName);
  await fs.unlink(path.join(deployment, 'app/server/backup-crypto.cjs'));
  const fallback = backup('run-backup');
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal((fallback.stderr.match(/fixture download/g) || []).length, 1);
  assert.equal((fallback.stderr.match(/正在下载 NuroSSH/g) || []).length, 1);
  assert.deepEqual(await fs.readdir(tempBundles), []);
  const completed = (await fs.readdir(path.join(deployment, 'backups'))).sort();
  for (const failure of ['download', 'encryption']) {
    const failed = backup('run-backup', { failure });
    assert.notEqual(failed.status, 0, failed.stderr);
    assert.equal((failed.stderr.match(/fixture download/g) || []).length, 1);
    assert.doesNotMatch(failed.stderr, /一致性备份已创建/);
    assert.deepEqual(await fs.readdir(tempBundles), []);
    assert.deepEqual((await fs.readdir(path.join(deployment, 'backups'))).sort(), completed);
    assert.deepEqual((await fs.readdir(path.join(deployment, 'data'))).filter(name => name.startsWith('.backup-')), []);
  }
  assert.equal(await fs.stat(archive).then(stat => stat.isFile()), true);
  await fs.writeFile(path.join(deployment, 'app/server/backup-crypto.cjs'), 'throw new Error("wrong helper");');
  const beforeUpgrade = backup('upgrade');
  assert.equal(beforeUpgrade.status, 0, beforeUpgrade.stderr);
  assert.match(beforeUpgrade.stderr, /一致性备份已创建/);
  assert.equal((beforeUpgrade.stderr.match(/fixture download/g) || []).length, 1);
  assert.deepEqual(await fs.readdir(tempBundles), []);
  await fs.mkdir(path.join(target,'data'),{recursive:true});await fs.writeFile(path.join(target,'docker-compose.yml'),'services: {}');await fs.writeFile(path.join(target,'data/do-not-lose'),'current-data');await fs.writeFile(path.join(target,'data/custom.db-wal'),'stale-wal');
  const restoreScript=`source "$1/install.sh"; ensure_host_dependencies(){ :; }; require_docker(){ :; }; require_compose(){ :; }; run_backup_codec(){ node "$1" "$2" "$3"; }; ensure_data_permissions(){ :; }; compose_cmd(){ [[ "$1" != up || "$FAIL_RESTORE" != 1 ]]; }; wait_service_ready(){ :; }; print_access_info(){ :; }; STATE_FILE="$2/state"; restore_service`;
  const external=path.join(tmp,'external');await fs.mkdir(external);const externalArchive=path.join(external,'moved.tar.gz.enc');await fs.copyFile(archive,externalArchive);
  const wrongKey=path.join(tmp,'wrong.key');await fs.writeFile(wrongKey,'1'.repeat(64),{mode:0o600});
  assert.throws(()=>execFileSync('bash',['-c',restoreScript,'test',root,tmp],{cwd:root,input:`${externalArchive}\n${wrongKey}\n${target}\ny\n`,env:{...process.env,FAIL_RESTORE:'0'},stdio:['pipe','pipe','pipe']}),/解密失败/);
  assert.equal(await fs.readFile(path.join(target,'data/do-not-lose'),'utf8'),'current-data');
  assert.throws(()=>execFileSync('bash',['-c',restoreScript,'test',root,tmp],{cwd:root,input:`${archive}\n${target}\ny\n`,env:{...process.env,FAIL_RESTORE:'1'},stdio:['pipe','pipe','pipe']}),/恢复失败/);
  assert.equal(await fs.readFile(path.join(target,'data/do-not-lose'),'utf8'),'current-data');
  execFileSync('bash',['-c',restoreScript,'test',root,tmp],{cwd:root,input:`${archive}\n${target}\ny\n`,env:{...process.env,FAIL_RESTORE:'0'},stdio:['pipe','pipe','pipe']});
  assert.equal(await fs.readFile(path.join(target,'secrets/master.key'),'utf8'),await fs.readFile(path.join(deployment,'secrets/master.key'),'utf8'));
  assert.match(await fs.readFile(path.join(target,'.env'),'utf8'),/CUSTOM=preserve/);await assert.rejects(fs.stat(path.join(target,'data/custom.db-wal')));
  const restored=new Database(path.join(target,'data/custom.db'),{readonly:true});assert.match(restored.prepare("SELECT value FROM app_kv WHERE key='state'").get().value,/old-server/);restored.close();
  const previous=(await fs.readdir(tmp)).find(n=>n.startsWith('restored.before-restore'));assert.equal(await fs.readFile(path.join(tmp,previous,'data/do-not-lose'),'utf8'),'current-data');
});
