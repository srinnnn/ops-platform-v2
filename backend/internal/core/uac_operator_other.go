//go:build !windows && !linux

package core

// UACRegistrationOperator identifies the account running this process.
func UACRegistrationOperator() (string, error) {
	return "", fail("UAC_OPERATOR_IDENTITY_UNAVAILABLE", 403)
}
