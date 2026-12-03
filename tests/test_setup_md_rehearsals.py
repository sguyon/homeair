"""SETUP.md lines from the 14 Nov rehearsals (Alex in Claude Code, Marcus in Codex), approved by Sacha ("ok for a)")."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def setup_md():
    return (ROOT / "SETUP.md").read_text()


def section(title):
    return setup_md().split(f"## {title}", 1)[1].split("\n## ", 1)[0]


def test_new_installs_use_the_same_relative_clone():
    get_home_air = section("1. Get Home Air")
    agent_clone = get_home_air.split("```bash\n", 1)[1].split("\n```", 1)[0]
    readme = (ROOT / "README.md").read_text()
    installation = readme.split("\n## Installation\n", 1)[1].split("\n## ", 1)[0]
    terminal_install = installation.split("```sh\n", 1)[1].split("\n```", 1)[0]
    assert terminal_install == agent_clone + " && ./homeair setup"
    assert "~/homeair" not in get_home_air


def test_the_first_look_asks_nothing_and_home_answers_stay_in_browser_setup():
    text = setup_md()
    assert "do not ask those questions again in chat" in text.split("## 1. Get Home Air", 1)[0]
    assert "```bash\n./homeair setup\n```" in section("2. Run the setup command")
    home = section("4. Your home")
    assert 'The page has three optional steps' in home and 'never in chat' in home
    assert '1475 Broadway, New York' in home and 'Times Square, New York' in home
    assert "Describe your home" not in text and "Connect AirGradient" not in text


def test_the_home_server_steps_without_offering_ssh():
    # Codex asked for the SSH address to copy the folder itself
    assert "Don't offer to copy the folder over SSH" in section("5. On a home server or a hosted server")


def test_the_check_uses_the_address_the_app_printed():
    # Claude Code checked localhost:5555, which another server held, while the app ran elsewhere
    assert "Use the address it prints" in section("2. Run the setup command")
