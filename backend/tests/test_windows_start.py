import os

import pytest

from app.services import agent_lookup, winpty_relay

NPM_SHIM = (
    "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"
    'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n'
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n'
)
PROMPT = 'Hello\n\n(Looking at x" & echo hi & ", take %PATH%)'


@pytest.fixture
def npm_folder(tmp_path):
    npm = tmp_path / "npm"
    script = npm / "node_modules" / "@anthropic-ai" / "claude-code" / "cli.js"
    script.parent.mkdir(parents=True)
    script.write_text("")
    (npm / "claude.cmd").write_text(NPM_SHIM)
    nodejs = tmp_path / "nodejs"
    nodejs.mkdir()
    (nodejs / "node.exe").write_text("")
    return npm, script, nodejs


@pytest.fixture(autouse=True)
def windows_which(monkeypatch):
    """shutil.which on Windows finds node.exe for "node" through PATHEXT; on the system running the tests it would look
    for a bare "node", so the PATH search is done here the way Windows does it."""

    def which(name, mode=os.F_OK | os.X_OK, path=None):
        for folder in (path or "").split(os.pathsep):
            if folder and os.path.isfile(os.path.join(folder, name + ".exe")):
                return os.path.join(folder, name + ".exe")
        return None

    monkeypatch.setattr(agent_lookup.shutil, "which", which)


def test_an_npm_shim_starts_its_node_script_directly_with_every_word_kept_as_it_is(npm_folder):
    npm, script, nodejs = npm_folder
    env = {"PATH": os.pathsep.join([str(npm), str(nodejs)]), "COMSPEC": "C:/Windows/System32/cmd.exe"}
    words = [str(npm / "claude.cmd"), "-p", PROMPT, "--output-format", "stream-json"]
    assert agent_lookup.start_argv(words, env, "win32") == [str(nodejs / "node.exe"), str(script), "-p", PROMPT, "--output-format", "stream-json"]


def test_a_node_beside_the_shim_is_preferred(npm_folder):
    npm, script, _nodejs = npm_folder
    (npm / "node.exe").write_text("")
    assert agent_lookup.start_argv([str(npm / "claude.cmd"), "--version"], {"PATH": ""}, "win32") == [str(npm / "node.exe"), str(script), "--version"]


def test_a_shim_naming_a_program_of_its_own_starts_that_program(tmp_path):
    exe = tmp_path / "node_modules" / "tool" / "bin" / "tool.exe"
    exe.parent.mkdir(parents=True)
    exe.write_text("")
    (tmp_path / "tool.cmd").write_text('@ECHO off\r\n"%~dp0\\node_modules\\tool\\bin\\tool.exe"   %*\r\n')
    assert agent_lookup.start_argv([str(tmp_path / "tool.cmd"), PROMPT], {"PATH": ""}, "win32") == [str(exe), PROMPT]


def test_a_batch_file_gets_the_command_interpreter_only_with_words_it_passes_on_unchanged(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "C:/Windows/System32/cmd.exe"}
    assert agent_lookup.start_argv([str(bat), "--version", "plain words", "a=b,c:d/e.f"], env, "win32") == [
        "C:/Windows/System32/cmd.exe", "/c", str(bat), "--version", "plain words", "a=b,c:d/e.f"]
    for word in ("two\nlines", "say \"hi\"", "100%", "%PATH%", "x|y", "^", "tab\x7f", "nul\x00", "bell\x07", "esc\x1b"):
        with pytest.raises(agent_lookup.CommandLineRefused):
            agent_lookup.start_argv([str(bat), word], env, "win32")


@pytest.mark.parametrize("char", list("&|<>^()!%\""))
def test_the_command_interpreter_refuses_its_special_characters_quoted_or_not(tmp_path, char):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    for word in (f"a{char}b", f"a {char} b", f"{char}", f"with space {char}"):
        with pytest.raises(agent_lookup.CommandLineRefused, match="standard input or a file"):
            agent_lookup.start_argv([str(bat), "--flag", word], env, "win32")


def test_a_refused_word_is_an_os_error_with_a_plain_message(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    with pytest.raises(OSError) as err:
        agent_lookup.start_argv([str(bat), "a & b"], {"PATH": "", "COMSPEC": "cmd.exe"}, "win32")
    assert isinstance(err.value, agent_lookup.CommandLineRefused) and "&" in str(err.value)


def test_a_batch_file_named_with_trailing_dots_spaces_or_a_stream_name_is_still_a_batch_file(tmp_path):
    bat = tmp_path / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    for name in (f"{bat}.", f"{bat}. .", str(tmp_path / "tool.BAT"), f"{bat}::$DATA", str(tmp_path / "tool.CmD..")):
        assert agent_lookup.start_argv([name, "--version"], env, "win32") == ["cmd.exe", "/c", name, "--version"]
        with pytest.raises(agent_lookup.CommandLineRefused):
            agent_lookup.start_argv([name, "a&b"], env, "win32")
    assert agent_lookup.start_argv([str(tmp_path / "tool.exe"), "a&b"], env, "win32") == [str(tmp_path / "tool.exe"), "a&b"]


def test_a_quoted_program_path_allows_no_other_quoted_word(tmp_path):
    folder = tmp_path / "with space"
    folder.mkdir()
    bat = folder / "tool.bat"
    bat.write_text("@echo off\r\n")
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    assert agent_lookup.start_argv([str(bat), "--version", "plain"], env, "win32") == ["cmd.exe", "/c", str(bat), "--version", "plain"]
    short = agent_lookup.short_name(str(bat))
    for word in ("plain words", ""):
        if short == str(bat):
            with pytest.raises(agent_lookup.CommandLineRefused):
                agent_lookup.start_argv([str(bat), word], env, "win32")
        else:
            assert agent_lookup.start_argv([str(bat), word], env, "win32") == ["cmd.exe", "/c", short, word]
    for word in ("a\tb", "a & b"):
        with pytest.raises(agent_lookup.CommandLineRefused):
            agent_lookup.start_argv([str(bat), word], env, "win32")
    at = tmp_path / "at @ space"
    at.mkdir()
    (at / "tool.bat").write_text("@echo off\r\n")
    at_short = agent_lookup.short_name(str(at / "tool.bat"))
    if at_short == str(at / "tool.bat"):
        with pytest.raises(agent_lookup.CommandLineRefused):
            agent_lookup.start_argv([str(at / "tool.bat"), "--version"], env, "win32")
    else:
        assert agent_lookup.start_argv([str(at / "tool.bat"), "--version"], env, "win32") == ["cmd.exe", "/c", at_short, "--version"]


def test_a_shim_whose_node_cannot_be_found_falls_back_to_the_checked_interpreter(npm_folder):
    npm, _script, _nodejs = npm_folder
    env = {"PATH": "", "COMSPEC": "cmd.exe"}
    assert agent_lookup.start_argv([str(npm / "claude.cmd"), "--version"], env, "win32") == ["cmd.exe", "/c", str(npm / "claude.cmd"), "--version"]
    with pytest.raises(agent_lookup.CommandLineRefused):
        agent_lookup.start_argv([str(npm / "claude.cmd"), "-p", PROMPT], env, "win32")


def test_the_windows_terminal_starts_an_npm_shim_as_its_node_script(npm_folder, monkeypatch):
    npm, script, nodejs = npm_folder
    monkeypatch.setenv("PATH", os.pathsep.join([str(npm), str(nodejs)]))
    assert winpty_relay.runnable([str(npm / "claude.cmd"), "--mcp-config", "{}"]) == [str(nodejs / "node.exe"), str(script), "--mcp-config", "{}"]
    assert winpty_relay.runnable(["C:/Program Files/PowerShell/7/pwsh.exe", "-NoLogo"]) == ["C:/Program Files/PowerShell/7/pwsh.exe", "-NoLogo"]


def test_starting_on_macos_and_linux_is_unchanged():
    argv = agent_lookup.start_argv(["/usr/local/bin/claude", "-p", PROMPT], {"SHELL": "/bin/zsh"}, "darwin")
    assert argv[:3] == ["/bin/zsh", "-l", "-c"] and argv[3].startswith("exec /usr/local/bin/claude -p '")


PNPM_SHIM = ('@SETLOCAL\r\n@IF NOT DEFINED NODE_PATH (\r\n  @SET "NODE_PATH=C:\\pnpm\\global\\5\\node_modules"\r\n) ELSE (\r\n'
             '  @SET "NODE_PATH=%NODE_PATH%;C:\\pnpm\\global\\5\\node_modules"\r\n)\r\n@IF EXIST "%~dp0\\node.exe" (\r\n'
             '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n) ELSE (\r\n'
             '  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)\r\n')


def _write(path, text=""):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def test_the_shared_finder_is_the_recorded_version_1_2_0():
    import hashlib
    from pathlib import Path

    raw = Path(agent_lookup.__file__).read_bytes()
    assert agent_lookup.VERSION == "1.2.0"
    assert hashlib.sha256(raw).hexdigest() == "83cce4f6826747d70ade7f0340e69602187ca27b8e386e0f913ac06b5bfd911b"


def test_a_pnpm_shim_that_sets_node_path_starts_node_and_its_script_without_carrying_node_path(tmp_path):
    shim = _write(tmp_path / "pnpm" / "claude.CMD", PNPM_SHIM)
    script = _write(tmp_path / "pnpm" / "global" / "5" / "node_modules" / "@anthropic-ai" / "claude-code" / "cli.js")
    nodejs = _write(tmp_path / "nodejs" / "node.exe")
    env = {"PATH": str(nodejs.parent), "COMSPEC": "cmd.exe"}
    assert agent_lookup.start_argv([str(shim), "-p", PROMPT], env, "win32") == [str(nodejs), str(script), "-p", PROMPT]
    beside = _write(tmp_path / "pnpm" / "node.exe")
    assert agent_lookup.start_argv([str(shim), "-p", PROMPT], env, "win32") == [str(beside), str(script), "-p", PROMPT]


def test_a_bun_shim_starts_bun_and_its_script(tmp_path):
    shim = _write(tmp_path / "bun" / "tool.cmd", '@"%~dp0\\bun.exe" "%~dp0\\install\\global\\node_modules\\tool\\cli.js" %*\r\n')
    script = _write(tmp_path / "bun" / "install" / "global" / "node_modules" / "tool" / "cli.js")
    bun = _write(tmp_path / "bun" / "bun.exe")
    assert agent_lookup.start_argv([str(shim), PROMPT], {"PATH": ""}, "win32") == [str(bun), str(script), PROMPT]


def test_a_shim_whose_lines_name_different_runners_or_that_sets_its_own_variables_is_not_followed(tmp_path):
    _write(tmp_path / "cli.js")
    _write(tmp_path / "node.exe")
    mixed = _write(tmp_path / "mixed.cmd", '"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\nbun "%~dp0\\cli.js" %*\r\n')
    assert agent_lookup.shim_target(str(mixed), {"PATH": ""}) is None
    own = _write(tmp_path / "own.cmd", '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\n')
    assert agent_lookup.shim_target(str(own), {"PATH": ""}) is None
    with pytest.raises(agent_lookup.CommandLineRefused):
        agent_lookup.start_argv([str(own), "a & b"], {"PATH": "", "COMSPEC": "cmd.exe"}, "win32")


@pytest.mark.parametrize("char", list("&|<>^()!%\"") + ["\x01"])
def test_the_program_path_is_held_to_the_same_rule_as_its_words(char):
    with pytest.raises(agent_lookup.CommandLineRefused, match="path of this program"):
        agent_lookup.start_argv([f"C:\\tools\\a{char}b\\tool.bat", "--version"], {"PATH": "", "COMSPEC": "cmd.exe"}, "win32")


@pytest.mark.parametrize(("name", "batch"), [("tool.cmd", True), ("TOOL.BAT", True), ("tool.cmd. .", True), ("tool.bat::$DATA", True),
                                             ("tool.exe", False), ("tool.cmd.exe", False), ("tool.cmdx", False)])
def test_batch_file_reads_the_name_as_windows_opens_it(name, batch):
    assert agent_lookup.batch_file(name) is batch
