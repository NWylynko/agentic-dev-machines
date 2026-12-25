# Agents start from the image their repository names (2026-12-24, ADM-303)

`src/dev_images.rs`. How to use it: `docs/custom-images.md`, "Let the repository name the image".

**Who chooses.** An image runs with the workspace's identity and logins. So an operator allows one image repository per registered repo, and the file only picks a build in it. Removing the repo from the registry removes the permission.

**The client no longer sends an image nobody typed** for a create with a repository: it sends `default_image`, and admission decides. Before, admission couldn't tell a default from a choice. A bot's create never had one; the release's image is filled in after `dev_images::apply`.

**A create sent again** finds its stored request and takes image and `image_from` from it, without asking GitHub.

**Time.** The client waits 30 s for an answer: GitHub gets 8 s for the file, the registry 15 s, and the release's date 5 s.

**The registry's answer** 404 refuses the create. Any other failure only makes the age unknown, because a node may already have the image.

**The file's text never reaches an error or a log.** Anyone who can push to the repo writes it.
