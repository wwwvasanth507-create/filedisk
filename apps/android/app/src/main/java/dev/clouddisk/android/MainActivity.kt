package dev.clouddisk.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import dev.clouddisk.android.network.CloudDiskClient
import dev.clouddisk.android.network.FileItem
import dev.clouddisk.android.network.StorageSummary
import dev.clouddisk.android.worker.ChunkUploadWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    CloudDiskApp()
                }
            }
        }
    }
}

@Composable
fun CloudDiskApp() {
    val context = LocalContext.current
    val client = remember { CloudDiskClient(context) }
    val scope = rememberCoroutineScope()

    var loggedIn by remember { mutableStateOf(client.accessToken != null) }
    var baseUrl by remember { mutableStateOf(client.baseUrl) }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    var summary by remember { mutableStateOf<StorageSummary?>(null) }
    var files by remember { mutableStateOf<List<FileItem>>(emptyList()) }
    var currentFolderId by remember { mutableStateOf<String?>(null) }
    var newFolderName by remember { mutableStateOf("") }

    fun refresh() {
        scope.launch {
            runCatching {
                withContext(Dispatchers.IO) {
                    val s = client.summary()
                    val f = client.listFiles(currentFolderId)
                    s to f
                }
            }.onSuccess { (s, f) ->
                summary = s
                files = f
            }.onFailure {
                errorMsg = it.message
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            val work = OneTimeWorkRequestBuilder<ChunkUploadWorker>()
                .setInputData(workDataOf("uri" to uri.toString(), "parentId" to currentFolderId))
                .build()
            WorkManager.getInstance(context).enqueue(work)
        }
    }

    LaunchedEffect(loggedIn, currentFolderId) {
        if (loggedIn) refresh()
    }

    if (!loggedIn) {
        Column(modifier = Modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("CloudDisk Mobile", style = MaterialTheme.typography.headlineMedium)
            OutlinedTextField(value = baseUrl, onValueChange = { baseUrl = it }, label = { Text("API URL") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = email, onValueChange = { email = it }, label = { Text("Email") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(
                value = password,
                onValueChange = { password = it },
                label = { Text("Password") },
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button(
                onClick = {
                    scope.launch {
                        client.baseUrl = baseUrl
                        val ok = withContext(Dispatchers.IO) { client.login(email, password) }
                        if (ok) loggedIn = true else errorMsg = "Login failed"
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("Sign In")
            }
        }
        return
    }

    Column(modifier = Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("CloudDisk", style = MaterialTheme.typography.headlineSmall)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { picker.launch(arrayOf("*/*")) }) { Text("Upload") }
                OutlinedButton(onClick = {
                    client.accessToken = null
                    loggedIn = false
                }) { Text("Sign Out") }
            }
        }

        summary?.let { s ->
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Text("Pool: ${s.bucketCount} R2 Buckets", style = MaterialTheme.typography.titleSmall)
                    val usedMb = s.totalUsedBytes / (1024 * 1024)
                    val capMb = s.totalCapacityBytes / (1024 * 1024)
                    Text("Used $usedMb MiB / $capMb MiB")
                }
            }
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = newFolderName,
                onValueChange = { newFolderName = it },
                label = { Text("Folder name") },
                modifier = Modifier.weight(1f),
            )
            Button(onClick = {
                if (newFolderName.isNotBlank()) {
                    scope.launch {
                        withContext(Dispatchers.IO) { client.createFolder(newFolderName.trim(), currentFolderId) }
                        newFolderName = ""
                        refresh()
                    }
                }
            }) { Text("New Folder") }
        }

        if (currentFolderId != null) {
            TextButton(onClick = { currentFolderId = null }) { Text("← Back to Root") }
        }

        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(files, key = { it.id }) { item ->
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            if (item.fileType == "folder") currentFolderId = item.id
                        },
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column {
                            Text(if (item.fileType == "folder") "📁 ${item.name}" else "📄 ${item.name}")
                            Text("${item.sizeBytes} bytes", style = MaterialTheme.typography.bodySmall)
                        }
                        TextButton(onClick = {
                            scope.launch {
                                withContext(Dispatchers.IO) { client.deleteFile(item.id) }
                                refresh()
                            }
                        }) { Text("Delete") }
                    }
                }
            }
        }
    }
}
