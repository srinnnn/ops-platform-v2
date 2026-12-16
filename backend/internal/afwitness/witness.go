// Package afwitness verifies a Windows stop attestation for a single approved
// execution. The cleanup key stays in the service and cannot sign stop records.
package afwitness

import (
	"crypto"
	"crypto/ed25519"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
)

const Context = "ops.af.stop.v1"

type Pair struct {
	Stop    ed25519.PublicKey
	cleanup ed25519.PrivateKey
}

// Parse accepts only the protected deployment value, never a request parameter.
func Parse(secret, task, execution string) *Pair {
	fields := strings.Split(secret, ":")
	if len(fields) != 5 || fields[0] != "v1" || fields[1] != task || fields[2] != execution ||
		task == "" || len(execution) != 32 {
		return nil
	}
	pub, e1 := hex.DecodeString(fields[3])
	seed, e2 := hex.DecodeString(fields[4])
	defer clear(seed)
	if e1 != nil || e2 != nil || len(pub) != ed25519.PublicKeySize || len(seed) != ed25519.SeedSize {
		return nil
	}
	priv := ed25519.NewKeyFromSeed(seed)
	if subtle.ConstantTimeCompare(pub, priv.Public().(ed25519.PublicKey)) == 1 {
		return nil
	}
	return &Pair{Stop: pub, cleanup: priv}
}

func (p *Pair) CleanupPublic() ed25519.PublicKey { return p.cleanup.Public().(ed25519.PublicKey) }
func (p *Pair) SignCleanup(raw []byte) []byte    { return ed25519.Sign(p.cleanup, raw) }

// BoundMessage prevents substitution of the human-readable challenge fields
// relative to the opaque digest of the protected lease and execution details.
func BoundMessage(task, execution string, last, observed time.Time, digest []byte) []byte {
	raw, _ := json.Marshal([5]string{task, execution, last.UTC().Format(time.RFC3339Nano), observed.UTC().Format(time.RFC3339Nano), hex.EncodeToString(digest)})
	return raw
}

func CheckStop(key ed25519.PublicKey, raw, sig []byte) bool {
	h := sha512.Sum512(raw)
	return len(key) == ed25519.PublicKeySize && ed25519.VerifyWithOptions(key, h[:], sig, &ed25519.Options{Hash: crypto.SHA512, Context: Context}) == nil
}
