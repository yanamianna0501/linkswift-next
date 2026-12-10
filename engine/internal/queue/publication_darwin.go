package queue

func moveExclusive(src, dst string) error {
	// renameatx_np, AT_FDCWD, RENAME_EXCL from the Darwin SDK.
	return renameAtExclusive(488, -2, 4, src, dst)
}
