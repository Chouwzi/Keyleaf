cask "keyleaf" do
  version "1.5.0"
  sha256 "REPLACE_WITH_UNIVERSAL2_DMG_SHA256"

  url "https://releases.keyleaf.app/v#{version}/Keyleaf_#{version}_universal.dmg"
  name "Keyleaf"
  desc "Structured lecture note-taking and audio study studio"
  homepage "https://github.com/Chouwzi/Keyleaf"

  depends_on macos: ">= :sonoma"

  app "Keyleaf.app"

  zap trash: [
    "~/Library/Application Support/com.keyleaf.desktop",
    "~/Library/Caches/com.keyleaf.desktop",
    "~/Library/Preferences/com.keyleaf.desktop.plist",
    "~/Library/Saved Application State/com.keyleaf.desktop.savedState",
  ]
end
