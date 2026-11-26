package core

import "golang.org/x/sys/windows"

// UACRegistrationOperator identifies the account running this process.
func UACRegistrationOperator() (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err == nil {
		identity := "windows-sid:" + user.User.Sid.String()
		if windowsOperatorID.MatchString(identity) {
			return identity, nil
		}
	}
	return "", fail("UAC_OPERATOR_IDENTITY_UNAVAILABLE", 403)
}
