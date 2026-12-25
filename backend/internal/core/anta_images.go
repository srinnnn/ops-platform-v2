package core

import "errors"

const antaImageApp = "p2-dam"

func (c Config) validateAntaImages() error {
	if c.AntaImageBrandID == "" {
		return nil
	}
	if !validUploadKey(c.AntaImageBrandID) || c.SharedNASRoot == "" || c.EnableLocal || (c.Mode != "test" &&
		(c.Mode != "production" || c.HA == nil || c.HA.ClusterID != sitWorkspaceCluster || c.HA.DeploymentEnvironment != "sit" ||
			c.PublicOrigin != "https://rscsiyu-sit.baozun.com")) {
		return errors.New("ANTA_IMAGE_SCOPE_INVALID")
	}
	return nil
}

func (a *App) registerAntaImages() error {
	if a.Config.SharedNASRoot == "" || (a.Config.Mode != "test" && (a.Config.HA == nil || a.Config.HA.DeploymentEnvironment != "sit" || a.Config.HA.ClusterID != sitWorkspaceCluster)) {
		return nil
	}
	if !a.DB.Migrator().HasTable(&antaImage{}) {
		if a.Config.AntaImageBrandID == "" {
			return nil
		}
		return errors.New("ANTA_IMAGE_MIGRATION_REQUIRED")
	}
	if err := CheckAntaImageBinding(a.DB, a.Config.AntaImageBrandID); err != nil {
		return err
	}
	if err := validateAntaImageSchema(a.DB); err != nil {
		return err
	}
	// Already stored files keep their original expiry after both listeners close.
	a.antaImages = &antaImageStore{app: a, clock: now}
	return nil
}
