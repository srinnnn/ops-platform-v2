package core

import (
	"os"
	"regexp"
	"strconv"
	"strings"
)

var linuxMachineID = regexp.MustCompile("^[0-9a-f]{32}$")

// UACRegistrationOperator identifies the account running this process.
func UACRegistrationOperator() (string, error) {
	uid := os.Geteuid()
	if uid > 0 && uid != 65534 {
		raw, err := os.ReadFile("/etc/machine-id")
		machine := strings.TrimSpace(string(raw))
		if err == nil && linuxMachineID.MatchString(machine) && machine != strings.Repeat("0", 32) {
			return "linux-uid:" + textHash("ops-core:uac-operator-host:v1:"+machine) + ":" + strconv.Itoa(uid), nil
		}
	}
	return "", fail("UAC_OPERATOR_IDENTITY_UNAVAILABLE", 403)
}
