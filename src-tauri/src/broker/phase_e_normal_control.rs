use serde_json::Value;
use std::fs::{self,File};
use std::io::{Read,Seek,SeekFrom};
use std::os::unix::fs::{MetadataExt,OpenOptionsExt};
use std::path::{Path,PathBuf};

const LIMIT:u64=128*1024;
fn private_file(metadata:&fs::Metadata)->Result<(),String>{
    if !metadata.is_file()||metadata.file_type().is_symlink()||metadata.uid()!=unsafe{libc::geteuid()}||metadata.nlink()!=1||metadata.mode()&0o7777!=0o600||metadata.len()>LIMIT{
        return Err("normal control must be a bounded original private file".into());
    }Ok(())
}
fn private_parent(path:&Path)->Result<(u64,u64),String>{
    let metadata=fs::symlink_metadata(path).map_err(|error|error.to_string())?;
    if !metadata.is_dir()||metadata.file_type().is_symlink()||metadata.uid()!=unsafe{libc::geteuid()}||metadata.mode()&0o7777!=0o700||fs::canonicalize(path).map_err(|error|error.to_string())?!=path{
        return Err("normal control parent is not canonical private owned storage".into());
    }Ok((metadata.dev(),metadata.ino()))
}
fn records(bytes:&[u8])->Result<Vec<Value>,String>{
    if bytes.len()>LIMIT as usize{return Err("normal control size exceeded".into());}
    let complete=bytes.iter().rposition(|byte|*byte==b'\n').ok_or("normal control has no complete record")?;
    bytes[..=complete].split(|byte|*byte==b'\n').filter(|line|!line.is_empty()).map(|line|serde_json::from_slice(line).map_err(|_|"normal control invalid JSON".to_string())).collect()
}

pub(super) struct NormalControl{path:PathBuf,file:File,identity:(u64,u64),parent_identity:(u64,u64),base:Value,consumed:Vec<u8>}
impl NormalControl{
    pub(super) fn open(path:&Path,temp:&Path,nonce:&str)->Result<Self,String>{
        let parent=path.parent().ok_or("normal control parent absent")?;
        if !path.is_absolute()||path.components().any(|part|matches!(part,std::path::Component::ParentDir))||parent!=fs::canonicalize(temp).map_err(|error|error.to_string())?{
            return Err("normal control must stay directly in owned TMPDIR".into());
        }
        let parent_identity=private_parent(parent)?;
        let named=fs::symlink_metadata(path).map_err(|error|error.to_string())?;private_file(&named)?;
        let mut file=fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW|libc::O_CLOEXEC|libc::O_NONBLOCK).open(path).map_err(|error|error.to_string())?;
        let metadata=file.metadata().map_err(|error|error.to_string())?;private_file(&metadata)?;
        if (metadata.dev(),metadata.ino())!=(named.dev(),named.ino()){return Err("normal control changed while opening".into());}
        let mut bytes=Vec::new();file.by_ref().take(LIMIT+1).read_to_end(&mut bytes).map_err(|error|error.to_string())?;
        let base=records(&bytes)?.first().cloned().ok_or("normal control base absent")?;
        if base["schemaVersion"]!="phase-e-normal-control-v1"||base["reportNonce"]!=nonce||base["uiIterations"]!=5||base["idleWindowMs"]!=2000
            ||!["product","reference"].iter().any(|surface|base["surface"]==*surface)||!["diagnostic","reference"].iter().any(|mode|base["mode"]==*mode)
            ||base["fixtureNonce"].as_str().map_or(true,|value|value.is_empty()||value.len()>128)||!base["rootPid"].is_null()||!base["request"].is_null(){
            return Err("normal control base contract differs".into());
        }
        let mut control=Self{path:path.to_owned(),file,identity:(metadata.dev(),metadata.ino()),parent_identity,base,consumed:Vec::new()};
        // The root can already have been bound while first opening. Check all
        // committed operations on every read, including the initial read.
        control.read(std::process::id())?;Ok(control)
    }
    pub(super) fn read(&mut self,root_pid:u32)->Result<Value,String>{
        if private_parent(self.path.parent().ok_or("normal control parent absent")?)?!=self.parent_identity{return Err("normal control original parent changed".into());}
        let named=fs::symlink_metadata(&self.path).map_err(|error|error.to_string())?;
        let opened=self.file.metadata().map_err(|error|error.to_string())?;
        private_file(&named)?;private_file(&opened)?;
        if self.identity!=(named.dev(),named.ino())||self.identity!=(opened.dev(),opened.ino()){return Err("normal control original file identity changed".into());}
        self.file.seek(SeekFrom::Start(0)).map_err(|error|error.to_string())?;
        let mut bytes=Vec::new();self.file.by_ref().take(LIMIT+1).read_to_end(&mut bytes).map_err(|error|error.to_string())?;
        let rows=records(&bytes)?;let complete=bytes.iter().rposition(|byte|*byte==b'\n').unwrap()+1;
        if !bytes[..complete].starts_with(&self.consumed){return Err("normal control committed prefix changed or truncated".into());}
        if rows.first()!=Some(&self.base){return Err("normal control original base changed".into());}
        let mut root_bound=false;let mut ids=std::collections::HashSet::new();
        for row in &rows{
            for key in ["schemaVersion","reportNonce","fixtureNonce","surface","mode","uiIterations","idleWindowMs"]{if row[key]!=self.base[key]{return Err("normal control configuration changed".into());}}
            if row["rootPid"].is_null(){if root_bound{return Err("normal control root binding reverted".into());}}
            else if row["rootPid"]==root_pid{root_bound=true;}else{return Err("normal control belongs to another root".into());}
            if !row["request"].is_null(){
                let request=&row["request"];
                if !root_bound||!["actions","idle-start","idle-end","active-start","active-run","active-end","final"].iter().any(|operation|request["operation"]==*operation)
                    ||request["id"].as_str().map_or(true,|id|id.is_empty()||id.len()>128||!ids.insert(id.to_owned()))||request["requestedAtMs"].as_u64().is_none(){
                    return Err("normal control operation invalid".into());
                }
            }
        }
        self.consumed=bytes[..complete].to_vec();rows.last().cloned().ok_or_else(||"normal control empty".into())
    }
}

#[cfg(test)]mod tests{
    use super::*;use serde_json::json;use std::io::Write;use std::os::unix::fs::{PermissionsExt,DirBuilderExt};
    struct TestDir{path:PathBuf,identity:(u64,u64)}
    impl Drop for TestDir{fn drop(&mut self){let metadata=fs::symlink_metadata(&self.path).unwrap();assert!(metadata.is_dir()&&!metadata.file_type().is_symlink()&&(metadata.dev(),metadata.ino())==self.identity&&metadata.uid()==unsafe{libc::geteuid()});fs::remove_dir_all(&self.path).unwrap();}}
    fn setup()->(TestDir,PathBuf,Value){
        let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory=std::env::temp_dir().join(format!("penguin-phase-e-full-startup-control-{}-{nonce}",std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&directory).unwrap();let parent=fs::canonicalize(directory).unwrap();let metadata=fs::symlink_metadata(&parent).unwrap();
        let temp=TestDir{path:parent.clone(),identity:(metadata.dev(),metadata.ino())};let path=parent.join("normal-control.jsonl");
        let base=json!({"schemaVersion":"phase-e-normal-control-v1","reportNonce":"run","fixtureNonce":"fixture","surface":"product","mode":"diagnostic","uiIterations":5,"idleWindowMs":2000,"rootPid":null,"request":null});
        let mut file=fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).unwrap();writeln!(file,"{}",base).unwrap();(temp,path,base)
    }
    fn append(path:&Path,row:&Value){writeln!(fs::OpenOptions::new().append(true).open(path).unwrap(),"{}",row).unwrap();}
    #[test]fn normal_control_preserves_original_prefix_and_targets_exact_root(){
        let (_temp,path,mut row)=setup();let mut control=NormalControl::open(&path,path.parent().unwrap(),"run").unwrap();
        row["rootPid"]=json!(std::process::id());append(&path,&row);assert_eq!(control.read(std::process::id()).unwrap()["rootPid"],std::process::id());
        row["request"]=json!({"id":"one","operation":"actions","requestedAtMs":1});append(&path,&row);assert_eq!(control.read(std::process::id()).unwrap()["request"]["id"],"one");
        assert!(control.read(std::process::id()+1).is_err());
        // An incomplete append is not a request; the committed prefix stays.
        write!(fs::OpenOptions::new().append(true).open(&path).unwrap(),"{{").unwrap();assert_eq!(control.read(std::process::id()).unwrap()["request"]["id"],"one");
        fs::write(&path,b"{}\n").unwrap();assert!(control.read(std::process::id()).is_err());
    }
    #[test]fn normal_control_rejects_foreign_nonce_modes_iterations_and_request(){
        for change in [json!({"mode":"subtree"}),json!({"uiIterations":1}),json!({"idleWindowMs":30000}),json!({"reportNonce":"foreign"})]{
            let (_temp,path,mut row)=setup();for(key,value)in change.as_object().unwrap(){row[key]=value.clone();}fs::write(&path,format!("{}\n",row)).unwrap();assert!(NormalControl::open(&path,path.parent().unwrap(),"run").is_err());
        }
        for operation in ["token","set-store","actions"]{let(_temp,path,mut row)=setup();let mut control=NormalControl::open(&path,path.parent().unwrap(),"run").unwrap();row["request"]=json!({"id":"one","operation":operation,"requestedAtMs":1});append(&path,&row);assert!(control.read(std::process::id()).is_err());}
    }
    #[test]fn normal_control_rejects_aliases_permissions_replacement_and_duplicate_ids(){
        let(_temp,path,base)=setup();fs::set_permissions(&path,fs::Permissions::from_mode(0o644)).unwrap();assert!(NormalControl::open(&path,path.parent().unwrap(),"run").is_err());fs::set_permissions(&path,fs::Permissions::from_mode(0o600)).unwrap();
        let alias=path.with_extension("alias");std::os::unix::fs::symlink(&path,&alias).unwrap();assert!(NormalControl::open(&alias,path.parent().unwrap(),"run").is_err());fs::remove_file(alias).unwrap();
        let link=path.with_extension("link");fs::hard_link(&path,&link).unwrap();assert!(NormalControl::open(&path,path.parent().unwrap(),"run").is_err());fs::remove_file(link).unwrap();
        let mut control=NormalControl::open(&path,path.parent().unwrap(),"run").unwrap();fs::rename(&path,path.with_extension("old")).unwrap();fs::write(&path,format!("{}\n",base)).unwrap();fs::set_permissions(&path,fs::Permissions::from_mode(0o600)).unwrap();assert!(control.read(std::process::id()).is_err());
        let(_temp,path,mut row)=setup();let mut control=NormalControl::open(&path,path.parent().unwrap(),"run").unwrap();row["rootPid"]=json!(std::process::id());row["request"]=json!({"id":"one","operation":"actions","requestedAtMs":1});append(&path,&row);control.read(std::process::id()).unwrap();append(&path,&row);assert!(control.read(std::process::id()).is_err());
    }
}
