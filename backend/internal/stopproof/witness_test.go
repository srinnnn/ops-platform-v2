package stopproof

import (
	"crypto"
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"strings"
	"testing"
)

const Context = "ops.fixture.stop.v1"

func TestIndependentKeys(t *testing.T) {
	task, ex := strings.Repeat("a", 32), strings.Repeat("b", 32)
	stop := ed25519.NewKeyFromSeed([]byte(strings.Repeat("c", 32)))
	prefix := "v1:" + task + ":" + ex + ":" + hex.EncodeToString(stop.Public().(ed25519.PublicKey)) + ":"
	valid := prefix + strings.Repeat("64", 32)
	if Parse(valid, ex, task) != nil || Parse(prefix+"-", task, ex) != nil || Parse(prefix+strings.Repeat("63", 32), task, ex) != nil {
		t.Fatal("invalid pair")
	}
	pair := Parse(valid, task, ex)
	raw := []byte("stop")
	h := sha512.Sum512(raw)
	sig, err := stop.Sign(nil, h[:], &ed25519.Options{Hash: crypto.SHA512, Context: Context})
	if err != nil || !CheckStop(pair.Stop, raw, sig, Context) || CheckStop(pair.Stop, raw, sig, "ops.other.stop.v1") || CheckStop(pair.Stop, []byte("changed"), sig, Context) || CheckStop(pair.CleanupPublic(), raw, sig, Context) || !ed25519.Verify(pair.CleanupPublic(), raw, pair.SignCleanup(raw)) {
		t.Fatal("signature separation")
	}
}
