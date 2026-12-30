package site

import _ "embed"

//go:embed assets/llms.txt
var embeddedLLMsTxt string

//go:embed assets/skill.md
var embeddedSkillMd string

//go:embed assets/agent-api.md
var embeddedAgentAPIMd string

//go:embed assets/changelog.json
var embeddedChangelogJSON []byte
