internal
Tests that already passed on the same commit are left out of pull requests and of npm run ci. main still runs every test before a release, unless a run that left nothing out tested exactly its tree.
