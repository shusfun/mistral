package shared

import _ "embed"

//go:embed translation-rules.json
var TranslationRulesJSON []byte

//go:embed paragraph-fixtures.json
var ParagraphFixturesJSON []byte
