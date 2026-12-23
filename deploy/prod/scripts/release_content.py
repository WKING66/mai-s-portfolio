"""Compare the files installed by the three image recipes, independent of packing times."""
import hashlib
import io
import tarfile
import zipfile

from runtime import Error


def add(digest, value):
    digest.update(len(value).to_bytes(8, "big"))
    digest.update(value)


def add_file(digest, stream):
    contents = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        contents.update(block)
    add(digest, contents.digest())


def jar_contents(digest, archive, *, nested=True):
    add(digest, archive.comment)
    for member in archive.infolist():
        # Spring Boot reads nested JARs without decompressing the outer ZIP entry.
        add(digest, repr((member.filename, member.external_attr, member.flag_bits,
                          member.compress_type, member.comment)).encode())
        with archive.open(member) as stream:
            if nested and member.filename.startswith("BOOT-INF/lib/") and member.filename.endswith(".jar"):
                with zipfile.ZipFile(io.BytesIO(stream.read())) as library:
                    jar_contents(digest, library, nested=False)
            else:
                add_file(digest, stream)


def tar_contents(digest, archive):
    for member in archive:
        # Modes, links and ordering affect extraction. Owner and timestamps are ignored
        # by the production recipes or are supplied by the packager.
        add(digest, repr((member.name, member.mode, member.type, member.linkname,
                          sorted((k, v) for k, v in member.pax_headers.items()
                                 if k not in {"mtime", "atime", "ctime", "uid", "gid", "uname", "gname"}))).encode())
        if member.isfile():
            with archive.extractfile(member) as stream:
                add_file(digest, stream)


def content_id(path, service, raw):
    digest = hashlib.sha256()
    try:
        if service == "spring":
            with zipfile.ZipFile(path) as archive:
                jar_contents(digest, archive)
        else:
            with tarfile.open(path, "r:gz") as archive:
                tar_contents(digest, archive)
    except (OSError, EOFError, tarfile.TarError, zipfile.BadZipFile, RuntimeError, NotImplementedError):
        # Unrecognized bundles are compared byte for byte. The Dockerfile still validates installation.
        return raw
    return digest.hexdigest()


def spring_migrations(archive, prefix=""):
    for name in archive.namelist():
        path = name.removeprefix("BOOT-INF/classes/")
        if path.startswith("db/") and path.endswith((".sql", ".class")):
            yield prefix + path, archive.read(name)
        elif path.startswith(("application", "bootstrap")) and path.endswith((".yml", ".yaml", ".properties")):
            yield prefix + path, archive.read(name)
        elif name.startswith("BOOT-INF/lib/") and name.endswith(".jar"):
            data = archive.read(name)
            if "/flyway-" in name:
                digest = hashlib.sha256()
                with zipfile.ZipFile(io.BytesIO(data)) as library:
                    jar_contents(digest, library, nested=False)
                yield name, digest.digest()
            else:
                with zipfile.ZipFile(io.BytesIO(data)) as library:
                    yield from spring_migrations(library, name + ":")


def ai_migrations(archive):
    for member in archive:
        name = member.name.removeprefix("./")
        if member.isfile() and (name == "alembic.ini" or name.startswith("migrations/")):
            with archive.extractfile(member) as stream:
                yield name, stream.read()


def migration_id(path, service):
    try:
        if service == "spring":
            with zipfile.ZipFile(path) as archive:
                entries = tuple(spring_migrations(archive))
        else:
            with tarfile.open(path, "r:gz") as archive:
                entries = tuple(ai_migrations(archive))
    except (OSError, EOFError, tarfile.TarError, zipfile.BadZipFile, RuntimeError, NotImplementedError) as error:
        raise Error(f"Cannot inspect {service} migration inputs: {path.name}") from error
    if not entries or len(entries) != len(dict(entries)):
        raise Error(f"Missing or ambiguous {service} migration inputs: {path.name}")
    digest = hashlib.sha256()
    for name, data in sorted(entries):
        add(digest, name.encode())
        add(digest, data)
    return digest.hexdigest()
