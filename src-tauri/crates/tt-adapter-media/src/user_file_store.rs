//! Attachment IO. Descendants of the configured data root may not be symlinks.
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use async_trait::async_trait;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tt_adapter_storage_core::file_system::{persist_file, unique_temp_path};
use tt_domain::errors::DomainError;
use tt_domain::models::user_directory::UserDirectory;
use tt_ports::user_files::UserFileStore;

#[derive(Debug, Clone)]
pub struct FilesystemUserFileStore {
    data_root: PathBuf,
}

impl FilesystemUserFileStore {
    pub fn from_data_root(data_root: impl AsRef<Path>) -> Self {
        Self {
            data_root: data_root.as_ref().to_owned(),
        }
    }

    async fn walk_root(&self, create: bool) -> Result<PathBuf, DomainError> {
        let mut root = fs::canonicalize(&self.data_root).await.map_err(|error| {
            DomainError::InternalError(format!(
                "Failed to resolve user files data root {}: {error}",
                self.data_root.display()
            ))
        })?;
        // Walk before creating: create_dir_all would follow an existing directory symlink.
        // The configured data root is trusted; every descendant belongs to confinement.
        let files_directory = UserDirectory::default_user(&root).files;
        let relative_root = files_directory
            .strip_prefix(&root)
            .map_err(|_| invalid_path())?;
        for segment in relative_root.components() {
            root.push(segment);
            if create {
                match fs::create_dir(&root).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                    Err(error) => {
                        return Err(DomainError::InternalError(format!(
                            "Failed to ensure user files directory {}: {error}",
                            root.display()
                        )));
                    }
                }
            }
            match fs::symlink_metadata(&root).await {
                Ok(metadata) if metadata.file_type().is_symlink() => return Err(invalid_path()),
                Ok(metadata) if create && !metadata.is_dir() => {
                    return Err(DomainError::InternalError(format!(
                        "User files directory is not a directory: {}",
                        root.display(),
                    )));
                }
                Ok(_) => {}
                Err(error)
                    if !create
                        && matches!(
                            error.kind(),
                            ErrorKind::NotFound | ErrorKind::NotADirectory
                        ) => {}
                Err(error) => {
                    return Err(DomainError::InternalError(format!(
                        "Failed to inspect user files directory {}: {error}",
                        root.display()
                    )));
                }
            }
        }
        Ok(root)
    }

    async fn resolve(&self, relative: &Path, create_root: bool) -> Result<PathBuf, DomainError> {
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(invalid_path());
        }
        let mut target = self.walk_root(create_root).await?;
        for segment in relative.components() {
            target.push(segment);
            match fs::symlink_metadata(&target).await {
                Ok(metadata) if metadata.file_type().is_symlink() => return Err(invalid_path()),
                Ok(_) => {}
                Err(error)
                    if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {}
                Err(error) => {
                    return Err(DomainError::InternalError(format!(
                        "Failed to inspect user file {}: {error}",
                        target.display()
                    )));
                }
            }
        }
        Ok(target)
    }
}

#[async_trait]
impl UserFileStore for FilesystemUserFileStore {
    async fn write_file(&self, relative_path: &Path, bytes: Vec<u8>) -> Result<(), DomainError> {
        let target = self.resolve(relative_path, true).await?;
        let temp = unique_temp_path(&target);
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .await
            .map_err(|error| {
                DomainError::InternalError(format!(
                    "Failed to stage user file {}: {error}",
                    temp.display()
                ))
            })?;
        let result = async {
            let written = async {
                file.write_all(&bytes).await?;
                file.flush().await
            }
            .await;
            if let Err(error) = written {
                drop(file);
                return Err(DomainError::InternalError(format!(
                    "Failed to save file {}: {error}",
                    temp.display()
                )));
            }
            persist_file(file, &temp, &target).await
        }
        .await;
        if result.is_err()
            && let Err(error) = fs::remove_file(&temp).await
            && error.kind() != ErrorKind::NotFound
        {
            tracing::warn!(
                "Failed to remove user-file staging {}: {error}",
                temp.display()
            );
        }
        result
    }

    async fn delete_file(&self, relative_path: &Path) -> Result<(), DomainError> {
        let target = self.resolve(relative_path, false).await?;
        if !is_regular_file(&target).await? {
            return Err(DomainError::NotFound("File not found".to_string()));
        }
        fs::remove_file(&target).await.map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                DomainError::NotFound("File not found".to_string())
            } else {
                DomainError::InternalError(format!("Failed to delete file: {error}"))
            }
        })
    }

    async fn is_file(&self, relative_path: &Path) -> Result<bool, DomainError> {
        let target = self.resolve(relative_path, false).await?;
        is_regular_file(&target).await
    }
}

async fn is_regular_file(path: &Path) -> Result<bool, DomainError> {
    match fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(invalid_path()),
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            Ok(false)
        }
        Err(error) => Err(DomainError::InternalError(format!(
            "Failed to check file: {error}"
        ))),
    }
}

fn invalid_path() -> DomainError {
    DomainError::InvalidData("Invalid path".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn filesystem_store_writes_finds_and_deletes_files() {
        let temp = tempfile::tempdir().expect("create temp dir");
        let store = FilesystemUserFileStore::from_data_root(temp.path());
        let relative = Path::new("notes.txt");

        assert!(!store.is_file(relative).await.expect("look up missing file"));
        store
            .write_file(relative, b"ok".to_vec())
            .await
            .expect("write file");
        assert!(store.is_file(relative).await.expect("look up written file"));

        store.delete_file(relative).await.expect("delete file");
        assert!(matches!(
            store.delete_file(relative).await,
            Err(DomainError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn a_lookup_that_fails_is_an_error_not_a_missing_file() {
        let temp = tempfile::tempdir().expect("create temp dir");
        let store = FilesystemUserFileStore::from_data_root(temp.path());

        let path_with_nul = Path::new("notes\0.txt");

        assert!(matches!(
            store.is_file(path_with_nul).await,
            Err(DomainError::InternalError(_))
        ));
        assert!(matches!(
            store.delete_file(path_with_nul).await,
            Err(DomainError::InternalError(_))
        ));
    }

    #[tokio::test]
    async fn attachments_replace_bytes_and_failed_publish_keeps_existing_state() {
        let temp = tempfile::tempdir().expect("create temp dir");
        let store = FilesystemUserFileStore::from_data_root(temp.path());
        let relative = Path::new("notes.txt");
        store
            .write_file(relative, b"old".to_vec())
            .await
            .expect("first upload");
        store
            .write_file(relative, b"new".to_vec())
            .await
            .expect("replace upload");
        assert_eq!(
            fs::read(temp.path().join("default-user/user/files/notes.txt"))
                .await
                .expect("read"),
            b"new",
        );
        assert!(matches!(
            store
                .write_file(Path::new("../outside.txt"), b"bad".to_vec())
                .await,
            Err(DomainError::InvalidData(_)),
        ));

        let blocked = temp.path().join("default-user/user/files/blocked.txt");
        fs::create_dir(&blocked).await.expect("blocking directory");
        fs::write(blocked.join("keep"), b"keep")
            .await
            .expect("existing contents");
        assert!(
            store
                .write_file(Path::new("blocked.txt"), b"bad".to_vec())
                .await
                .is_err()
        );
        assert_eq!(
            fs::read(blocked.join("keep"))
                .await
                .expect("retained contents"),
            b"keep"
        );
        let mut entries = fs::read_dir(blocked.parent().expect("parent"))
            .await
            .expect("list");
        while let Some(entry) = entries.next_entry().await.expect("entry") {
            assert!(!entry.file_name().to_string_lossy().ends_with(".tmp"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlink_files_directories_and_user_roots_cannot_escape_confinement() {
        let root = tempfile::tempdir().expect("create data root");
        let outside = tempfile::tempdir().expect("create outside dir");
        fs::write(outside.path().join("notes.txt"), b"outside")
            .await
            .expect("outside file");
        let store = FilesystemUserFileStore::from_data_root(root.path());
        store.walk_root(true).await.expect("root");
        let files_root = root.path().join("default-user/user/files");
        std::os::unix::fs::symlink(
            outside.path().join("notes.txt"),
            files_root.join("notes.txt"),
        )
        .expect("file link");
        std::os::unix::fs::symlink(outside.path(), files_root.join("linked"))
            .expect("directory link");
        for relative in [Path::new("notes.txt"), Path::new("linked/notes.txt")] {
            assert!(matches!(
                store.write_file(relative, b"bad".to_vec()).await,
                Err(DomainError::InvalidData(_))
            ));
            assert!(matches!(
                store.is_file(relative).await,
                Err(DomainError::InvalidData(_))
            ));
            assert!(matches!(
                store.delete_file(relative).await,
                Err(DomainError::InvalidData(_))
            ));
        }
        assert_eq!(
            fs::read(outside.path().join("notes.txt"))
                .await
                .expect("outside preserved"),
            b"outside"
        );
        std::os::unix::fs::symlink(
            outside.path().join("missing.txt"),
            files_root.join("dangling.txt"),
        )
        .expect("dangling link");
        assert!(matches!(
            store.is_file(Path::new("dangling.txt")).await,
            Err(DomainError::InvalidData(_))
        ));

        for linked_root in [
            Path::new("default-user"),
            Path::new("default-user/user"),
            Path::new("default-user/user/files"),
        ] {
            let data_root = tempfile::tempdir().expect("create data root");
            let link = data_root.path().join(linked_root);
            fs::create_dir_all(link.parent().expect("parent"))
                .await
                .expect("parent directory");
            std::os::unix::fs::symlink(outside.path(), link).expect("root link");
            let store = FilesystemUserFileStore::from_data_root(data_root.path());
            assert!(matches!(
                store
                    .write_file(Path::new("notes.txt"), b"bad".to_vec())
                    .await,
                Err(DomainError::InvalidData(_))
            ));
        }
    }
}
