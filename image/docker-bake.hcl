# Builds every ADM role image from image/Dockerfile in one BuildKit run, so shared
# stages build once and the roles build in parallel. CI loads them as ROLE:ci for
# the smoke tests, then sets PUSH_REPO to push the same builds untagged, by digest;
# the promote job tags those digests only after verify passes.
# Local: docker buildx bake -f image/docker-bake.hcl

variable "PUSH_REPO" {
  default = ""
}

# "gha" in CI: each role keeps its layer cache in the Actions cache and reads all of them.
variable "CACHE" {
  default = ""
}

# The ADM release (`sha-<commit>`) these images belong to. Images built FROM one
# inherit the label, so `adm update-workspace` can tell which release a custom
# image is built on (ADM-215, src/image_builds.rs). Unset for local builds.
variable "ADM_IMAGE_RELEASE" {
  default = ""
}

# The ISO week whose Debian packages and Chromium the workspace images get (ADM-276).
# CI sets it. Unset for local builds, which keep the packages they have cached.
variable "ADM_PACKAGES_WEEK" {
  default = ""
}

group "default" {
  targets = ["roles"]
}

target "roles" {
  name       = role
  matrix     = { role = ["adm-control", "adm-repositories", "adm-workspace", "adm-code", "adm-bot", "adm-dev"] }
  context    = "."
  dockerfile = "image/Dockerfile"
  target     = role
  platforms  = ["linux/amd64"]
  args       = ADM_PACKAGES_WEEK == "" ? {} : { ADM_PACKAGES_WEEK = ADM_PACKAGES_WEEK }
  labels     = ADM_IMAGE_RELEASE == "" ? {} : { "dev.adm.release" = ADM_IMAGE_RELEASE }
  cache-from = CACHE == "gha" ? [for r in ["adm-control", "adm-repositories", "adm-workspace", "adm-code", "adm-bot", "adm-dev"] : "type=gha,scope=${r}"] : []
  cache-to   = CACHE == "gha" ? ["type=gha,mode=max,scope=${role}"] : []
  tags       = PUSH_REPO == "" ? ["${role}:ci"] : []
  output     = PUSH_REPO == "" ? ["type=docker"] : ["type=image,name=${PUSH_REPO}/${role},push-by-digest=true,name-canonical=true,push=true"]
}

# The /repos file system tests of CI's job `repositories` (ADM-288). Not in a group,
# so only a build that names it makes it. It reads the roles' cache and writes none:
# the Actions cache is full, and the roles' small downloads depend on theirs.
target "repositories-test" {
  context    = "."
  dockerfile = "image/Dockerfile"
  target     = "repositories-test"
  platforms  = ["linux/amd64"]
  cache-from = CACHE == "gha" ? ["type=gha,scope=adm-repositories", "type=gha,scope=adm-dev"] : []
  tags       = ["repositories-test:ci"]
  output     = ["type=docker"]
}
