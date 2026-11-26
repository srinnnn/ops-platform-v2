package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

func manageFieldDictionary(db *gorm.DB, command, actor, version, descriptor, expected, reason string) error {
	var result core.FieldDictionaryVersionInfo
	var err error
	switch command {
	case "import-field-dictionary":
		if descriptor == "" || expected != "" || reason != "" {
			return errors.New("COMMAND_INVALID")
		}
		source, err := readDictionaryDescriptor(descriptor)
		if err != nil {
			return err
		}
		result, err = core.ImportFieldDictionary(db, actor, version, source)
		if err != nil {
			return dictionaryCommandError(err)
		}
	case "publish-field-dictionary":
		if descriptor != "" {
			return errors.New("COMMAND_INVALID")
		}
		result, err = core.PublishFieldDictionary(db, actor, version, expected, reason)
		if err != nil {
			return dictionaryCommandError(err)
		}
	default:
		return errors.New("COMMAND_INVALID")
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func readDictionaryDescriptor(path string) (core.FieldDictionaryConfig, error) {
	var source core.FieldDictionaryConfig
	invalid := errors.New("FIELD_DICTIONARY_IMPORT_DESCRIPTOR_INVALID")
	file, err := os.Open(path)
	if err != nil {
		return source, invalid
	}
	defer file.Close()
	const maxBytes = 64 << 10
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > maxBytes {
		return source, invalid
	}
	decoder := json.NewDecoder(io.LimitReader(file, maxBytes+1))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&source); err != nil {
		return source, invalid
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return source, invalid
	}
	return source, nil
}

func dictionaryCommandError(err error) error {
	var api *core.APIError
	if errors.As(err, &api) {
		return errors.New(api.Code)
	}
	return errors.New("FIELD_DICTIONARY_MAINTENANCE_FAILED")
}

func authorizeDictionaryOperator(c core.Config, expectedDatabase string) (string, error) {
	if c.FieldDictionary == nil || c.FieldDictionary.Storage != "postgresql" {
		return "", errors.New("FIELD_DICTIONARY_POSTGRESQL_REQUIRED")
	}
	fingerprint, err := core.DatabaseFingerprint(c)
	if err != nil || expectedDatabase == "" || fingerprint != expectedDatabase {
		return "", errors.New("FIELD_DICTIONARY_DATABASE_MISMATCH")
	}
	identity, err := core.UACRegistrationOperator()
	if err != nil || c.FieldDictionaryOperators[identity] == "" {
		return "", errors.New("FIELD_DICTIONARY_OPERATOR_DENIED")
	}
	return c.FieldDictionaryOperators[identity], nil
}
