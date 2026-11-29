import fcntl
import os
import re
import stat
import struct
import sys

out = sys.stdout.buffer


def frame(value):
    out.write(struct.pack('>Q', len(value)))
    out.write(value)


def stable(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def attributes(path):
    names = sorted(os.fsencode(name) for name in os.listxattr(path, follow_symlinks=False))
    return [(name, os.getxattr(path, name, follow_symlinks=False)) for name in names]


def assert_no_nested_mounts(target, lines):
    prefix = target.rstrip(b'/') + b'/'
    found = False
    for line in lines:
        fields = line.split()
        if len(fields) < 10 or b'-' not in fields:
            raise RuntimeError('invalid mountinfo')
        mount = fields[4]
        if re.search(rb'\\(?![0-7]{3})', mount):
            raise RuntimeError('invalid mountinfo escape')
        mount = re.sub(rb'\\([0-7]{3})',
                       lambda match: bytes([int(match.group(1), 8)]), mount)
        if not mount.startswith(b'/'):
            raise RuntimeError('invalid mountpoint')
        found = True
        if mount.startswith(prefix):
            raise RuntimeError('nested mount is not supported')
    if not found:
        raise RuntimeError('empty mountinfo')


def check_mounts(target):
    with open('/proc/self/mountinfo', 'rb') as mountinfo:
        assert_no_nested_mounts(target, mountinfo)


def inode_flags(fd):
    value = bytearray(8)
    command = 0x80006601 | (struct.calcsize('@l') << 16)
    fcntl.ioctl(fd, command, value, True)
    return struct.unpack_from('=I', value)[0]


def visit(parent, name, relative, seen, device=None):
    path = b'/proc/self/fd/' + str(parent).encode() + b'/' + name
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if device is not None and before.st_dev != device:
        raise RuntimeError('nested filesystem is not supported')
    mode = before.st_mode
    if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode) or stat.S_ISLNK(mode)):
        raise RuntimeError('unsupported filesystem entry')
    attrs = attributes(path)
    frame(relative)
    for value in (mode, before.st_uid, before.st_gid, before.st_nlink,
                  before.st_size, before.st_mtime_ns):
        frame(str(value).encode())
    frame(str(len(attrs)).encode())
    for attr_name, value in attrs:
        frame(attr_name)
        frame(value)
    identity = (before.st_dev, before.st_ino)
    if stat.S_ISLNK(mode):
        frame(os.readlink(name, dir_fd=parent))
    elif stat.S_ISREG(mode):
        frame(seen.get(identity, b''))
        seen.setdefault(identity, relative)
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            if stable(os.fstat(fd)) != stable(before):
                raise RuntimeError('file changed before reading')
            flags = inode_flags(fd)
            frame(str(flags).encode())
            remaining = before.st_size
            while remaining:
                chunk = os.read(fd, min(1024 * 1024, remaining))
                if not chunk:
                    raise RuntimeError('short file read')
                out.write(chunk)
                remaining -= len(chunk)
            if os.read(fd, 1) or stable(os.fstat(fd)) != stable(before):
                raise RuntimeError('file changed while reading')
            if inode_flags(fd) != flags:
                raise RuntimeError('file flags changed while reading')
        finally:
            os.close(fd)
    else:
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            if stable(os.fstat(fd)) != stable(before):
                raise RuntimeError('directory changed before reading')
            flags = inode_flags(fd)
            frame(str(flags).encode())
            names = sorted(os.fsencode(item) for item in os.listdir(fd))
            frame(str(len(names)).encode())
            for child in names:
                visit(fd, child, relative + b'/' + child, seen, before.st_dev)
            if stable(os.fstat(fd)) != stable(before):
                raise RuntimeError('directory changed while reading')
            if inode_flags(fd) != flags:
                raise RuntimeError('directory flags changed while reading')
        finally:
            os.close(fd)
    if stable(os.stat(name, dir_fd=parent, follow_symlinks=False)) != stable(before):
        raise RuntimeError('entry changed while reading')
    if attributes(path) != attrs:
        raise RuntimeError('attributes changed while reading')


def main():
    target = os.path.normpath(os.fsencode(sys.argv[1]))
    if not target.startswith(b'/'):
        raise RuntimeError('volume path must be absolute')
    check_mounts(target)
    parent, name = os.path.split(target)
    root = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        visit(root, name, b'.', {})
    finally:
        os.close(root)
    check_mounts(target)
    out.flush()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
