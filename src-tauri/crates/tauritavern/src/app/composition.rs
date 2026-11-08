mod adapters;
mod environment;
mod services;

use std::path::Path;
use std::sync::Arc;

use tt_adapter_media::FilesystemHostResourceStore;
use tt_adapter_storage_core::bundled_resources::read_resource_bytes;
use tt_adapter_storage_core::file_system::DataDirectory;
use tt_adapter_sync::SyncAutomationStore;
use tt_application::services::safe_mode_service::SafeModeService;
use tt_domain::errors::DomainError;

use super::{AppServices, StartupProfile};

pub(crate) use environment::HostEnvironment;

pub(super) async fn initialize_data_directory(
    data_root: &Path,
) -> Result<DataDirectory, DomainError> {
    tt_runtime::initialize_data_directory(data_root).await
}

pub(super) async fn build_services(
    environment: &HostEnvironment,
    app_root: &Path,
    data_directory: &DataDirectory,
    startup_profile: &StartupProfile,
) -> Result<AppServices, DomainError> {
    services::build(environment, app_root, data_directory, startup_profile).await
}

pub(super) async fn safe_mode_service(
    environment: &HostEnvironment,
    data_root: &Path,
) -> Result<SafeModeService, DomainError> {
    let data_directory = DataDirectory::new(data_root.to_path_buf());
    let factory_user_css = read_resource_bytes(
        environment.bundled_resources.clone(),
        "default/content/user.css",
    )
    .await?;
    let settings_repository = tt_runtime::settings_repository(
        &data_directory,
        environment.bundled_resources.clone(),
        super::startup_profile::initial_tauritavern_settings(),
        environment.page_generation.clone(),
        crate::platform::ipc::COMMIT_FRAME_BYTES,
    )
    .await?;
    tt_runtime::prepare_user_data(&settings_repository, &data_directory).await?;

    Ok(SafeModeService::new(
        settings_repository,
        tt_runtime::avatar_repository(&data_directory),
        tt_runtime::extension_repository(&data_directory, environment.http_client_pool.clone()),
        Arc::new(FilesystemHostResourceStore::from_data_root(data_root)),
        Arc::new(SyncAutomationStore::new(
            data_directory.default_user().to_path_buf(),
        )),
        factory_user_css,
    ))
}
