# Release notes

One file per release, named after its tag: `v0.7.0.md`. It goes into the release pull request together with the version bump.

CI puts the file above the generated part (versions, firmware recipes), so the release is published with the full text. CI fails while the file for the current version is missing or empty; prerelease versions (with a hyphen) may go without.
