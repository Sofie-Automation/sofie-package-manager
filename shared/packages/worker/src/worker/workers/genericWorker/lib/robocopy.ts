import * as cp from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { CancelablePromise } from '../../../lib/cancelablePromise.js'

export function roboCopyFile(src: string, dst: string, progress?: (progress: number) => void): CancelablePromise<void> {
	if (process.platform !== 'win32') {
		throw new Error('Only Win32 environment is supported for RoboCopy')
	}
	return new CancelablePromise<void>((resolve, reject, onCancel) => {
		const srcFolder = path.dirname(src)
		const dstFolder = path.dirname(dst)
		const srcFileName = path.basename(src)
		const dstFileName = path.basename(dst)

		let cancelled = false

		let rbcpy: cp.ChildProcess | undefined = cp.spawn('robocopy', [
			'/bytes',
			'/njh', // Specifies that there is no job header.
			'/njs', // Specifies that there is no job summary.
			// '/mt', // multi-threading
			// '/z', // Copies files in restartable mode.
			srcFolder,
			dstFolder,
			srcFileName,
		])

		// Change priority of the process:
		// wmic is removed from recent Windows builds (and its use is an AV heuristic); use the Node API instead
		if (rbcpy.pid !== undefined) {
			try {
				os.setPriority(rbcpy.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
			} catch {
				// Best effort, same as before: a failure to lower priority should not fail the copy
			}
		}

		const errors: string[] = []
		const output: string[] = []

		if (!rbcpy.stdout) throw new Error(`Unknown error: rbcpy.stdout is null`)
		if (!rbcpy.stderr) throw new Error(`Unknown error: rbcpy.stderr is null`)

		rbcpy.stdout.on('data', (data) => {
			const m = data
				.toString()
				.trim()
				.match(/(\d+\.?\d+)%$/) // match the last reported number in the output
			if (m) {
				const num = parseFloat(m[1])
				if (typeof progress === 'function') {
					progress(num)
				}
			}
			output.push(data.toString())
		})

		rbcpy.stderr.on('data', (data) => {
			errors.push(data.toString().trim())
		})

		rbcpy.on('exit', (code) => {
			rbcpy = undefined
			onRobocopyExit(code).then(resolve, reject)
		})

		const onRobocopyExit = async (code: number | null) => {
			if (cancelled) return

			if (
				code === 0 || // No errors occurred, and no copying was done.
				(code && (code & 1) === 1) // One or more files were copied successfully (that is, new files have arrived).
			) {
				// Robocopy's code for successfully copying files is 1 at LSB: https://ss64.com/nt/robocopy-exit.html
				if (srcFileName !== dstFileName) {
					await fs.promises.rename(path.join(dstFolder, srcFileName), path.join(dstFolder, dstFileName))
				}
				if (cancelled) return

				// Also update the modified timestamp, since Robocopy will have copied the original created & modified date.
				// This is useful to avoid the cleanup cronjob from deleting the file too soon.
				await fs.promises.utimes(path.join(dstFolder, dstFileName), new Date(), new Date())

				// All done!
			} else {
				throw new Error(`RoboCopy failed with code ${code}: ${output.join(', ')}, ${errors.join(', ')}`)
			}
		}

		onCancel(() => {
			cancelled = true
			if (rbcpy !== undefined) {
				if (rbcpy.pid !== undefined) cp.spawn('taskkill', ['/pid', rbcpy.pid.toString(), '/f', '/t'])
				rbcpy = undefined
			}
		})
	})
}
